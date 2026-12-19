/* Режим „Еднолинейна схема“: PDF → плочки → AI извличане → редакция → спецификации, чертежи, КСС. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const core = window.DiagramCore;
  const catalog = window.CATALOG;
  const app = () => window.__offers || {};

  // Параметри на нарязването. Gemini получава всяка плочка с най-високата резолюция за изображения.
  const TILE_PX = 1600; // страна на плочка
  const OVERLAP = 0.1; // застъпване
  const TARGET_DPI = 200; // при 200 dpi дребните надписи на апаратите са ~15 px високи
  const MAX_TILES = 36;
  const MAX_PAYLOAD = 16 * 1024 * 1024;
  // Големият лист се разчита на няколко паралелни заявки – вертикални ивици от колони плочки.
  // Времето на една заявка зависи главно от броя изходни токени (~190/с), а Cloudflare чака
  // Gemini най-много ~100 s, затова всяка ивица трябва да е достатъчно малка. Безплатният план
  // на Gemini има лимит заявки в минута – не пращаме повече от MAX_PARTS наведнъж.
  const MAX_PARTS = 4;
  const MIN_TILES_PER_PART = 2;

  const st = {
    pdf: null,
    file: null,
    pageNo: 1,
    rotation: 0,
    extraction: null, // суровите данни (редактират се в таблицата)
    result: null, // анализ от DiagramCore
    panel: 0,
    tab: "checks",
    brand: "schneider",
    usage: null,
    parts: null, // кеш на готовите части при повторен опит: { sig, results: [] }
  };

  let pdfjs = null;
  async function loadPdfjs() {
    if (pdfjs) return pdfjs;
    pdfjs = await import(new URL("vendor/pdfjs/pdf.min.mjs", document.baseURI).href);
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("vendor/pdfjs/pdf.worker.min.mjs", document.baseURI).href;
    return pdfjs;
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }
  const money = (n) => (Number(n) || 0).toLocaleString("bg-BG", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
  const numBg = (n) => String(Math.round((Number(n) || 0) * 100) / 100).replace(".", ",");
  function toast(t) {
    const el = $("toast");
    el.textContent = t;
    el.hidden = false;
    setTimeout(() => (el.hidden = true), 4000);
  }
  function setStatus(text, busy) {
    $("dgStatus").innerHTML = (busy ? '<span class="spinner"></span>' : "") + esc(text);
  }

  // ------------------------------------------------------------ 1. Зареждане и преглед

  async function start(file, notes) {
    st.file = file;
    st.notes = notes;
    $("diagramCard").hidden = false;
    $("resultCard").hidden = true;
    $("chatCard").hidden = true;
    $("offerCard").hidden = true;
    setStatus("Зареждам PDF…", true);
    try {
      const lib = await loadPdfjs();
      st.pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      $("dgPage").max = st.pdf.numPages;
      $("dgPage").value = 1;
      $("dgPages").textContent = `от ${st.pdf.numPages}`;
      await selectPage(1, true);
      $("diagramCard").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      console.error(err);
      setStatus("Грешка при четене на PDF: " + err.message);
    }
  }

  async function selectPage(n, auto) {
    st.pageNo = n;
    const page = await st.pdf.getPage(n);
    if (auto) {
      // Чертежите често са завъртени в портретна страница. Ако листът е много по-висок, отколкото широк,
      // приемаме, че е завъртян на 90°; потребителят може да коригира с бутоните.
      const v = page.getViewport({ scale: 1, rotation: page.rotate });
      st.rotation = (page.rotate + (v.height > v.width * 1.3 ? 90 : 0)) % 360;
    }
    await renderPreview();
  }

  async function renderPreview() {
    const page = await st.pdf.getPage(st.pageNo);
    const box = $("dgPreview");
    const v1 = page.getViewport({ scale: 1, rotation: st.rotation });
    const scale = Math.min(900 / v1.width, 600 / v1.height) * (window.devicePixelRatio || 1);
    const v = page.getViewport({ scale, rotation: st.rotation });
    const c = document.createElement("canvas");
    c.width = Math.round(v.width);
    c.height = Math.round(v.height);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: v }).promise;
    c.style.width = Math.round(v.width / (window.devicePixelRatio || 1)) + "px";
    box.innerHTML = "";
    box.appendChild(c);
    // мрежа на плочките
    const plan = tilePlan(v1);
    const k = v.width / plan.W;
    const ov = document.createElement("div");
    ov.className = "tile-grid";
    for (const t of plan.tiles) {
      const d = document.createElement("div");
      d.style.left = (t.x * k) / (window.devicePixelRatio || 1) + "px";
      d.style.top = (t.y * k) / (window.devicePixelRatio || 1) + "px";
      d.style.width = (t.w * k) / (window.devicePixelRatio || 1) + "px";
      d.style.height = (t.h * k) / (window.devicePixelRatio || 1) + "px";
      ov.appendChild(d);
    }
    box.appendChild(ov);
    setStatus(`Лист ${st.pageNo}, завъртане ${st.rotation}°. Ще бъде изпратен като ${plan.tiles.length} плочки по ~${TILE_PX} px (${Math.round(plan.dpi)} dpi) + 1 преглед. Проверете, че текстът е хоризонтален.`);
  }

  function tilePlan(v1) {
    // v1: viewport при scale 1 (точки). Избира мащаб, така че плочките да са ≤ MAX_TILES.
    let dpi = TARGET_DPI;
    for (;;) {
      const scale = dpi / 72;
      const W = Math.round(v1.width * scale);
      const H = Math.round(v1.height * scale);
      const step = Math.round(TILE_PX * (1 - OVERLAP));
      const nx = Math.max(1, Math.ceil((W - TILE_PX) / step) + 1);
      const ny = Math.max(1, Math.ceil((H - TILE_PX) / step) + 1);
      if (nx * ny <= MAX_TILES || dpi <= 100) {
        const tiles = [];
        for (let r = 0; r < ny; r++)
          for (let c = 0; c < nx; c++) {
            const x = Math.min(c * step, Math.max(0, W - TILE_PX));
            const y = Math.min(r * step, Math.max(0, H - TILE_PX));
            tiles.push({ r, c, x, y, w: Math.min(TILE_PX, W), h: Math.min(TILE_PX, H) });
          }
        return { dpi, scale, W, H, nx, ny, tiles };
      }
      dpi -= 20;
    }
  }

  async function renderTiles() {
    const page = await st.pdf.getPage(st.pageNo);
    const v1 = page.getViewport({ scale: 1, rotation: st.rotation });
    const plan = tilePlan(v1);
    const v = page.getViewport({ scale: plan.scale, rotation: st.rotation });
    const images = [];
    // преглед
    const ovScale = 1536 / Math.max(v1.width, v1.height);
    images.push({ ...(await renderRegion(page, page.getViewport({ scale: ovScale, rotation: st.rotation }), 0, 0, Math.round(v1.width * ovScale), Math.round(v1.height * ovScale), "image/jpeg")), label: "Преглед на целия лист (само за ориентация):", overview: true });
    let skipped = 0;
    for (const [i, t] of plan.tiles.entries()) {
      setStatus(`Подготвям плочка ${i + 1} от ${plan.tiles.length}…`, true);
      const img = await renderRegion(page, v, t.x, t.y, t.w, t.h, "image/png");
      if (img.ink < 0.002) {
        skipped++;
        continue; // празна плочка – не харчим токени
      }
      const pct = (a, b) => Math.round((a / b) * 100);
      images.push({
        ...img,
        label: `Плочка ред ${t.r + 1}, колона ${t.c + 1} (x ${pct(t.x, plan.W)}–${pct(t.x + t.w, plan.W)}%, y ${pct(t.y, plan.H)}–${pct(t.y + t.h, plan.H)}% от листа):`,
        tile: { c: t.c, x0: (t.x / plan.W) * 100, x1: ((t.x + t.w) / plan.W) * 100 },
      });
    }
    const size = images.reduce((a, x) => a + x.data.length, 0);
    if (size > MAX_PAYLOAD) throw new Error("Изображенията са твърде големи за една заявка. Опитайте с по-малък лист.");
    return { images, plan, skipped, size };
  }

  async function renderRegion(page, viewport, x, y, w, h, mime) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    await page.render({ canvasContext: ctx, viewport, transform: [1, 0, 0, 1, -x, -y] }).promise;
    // дял „мастило“ – за пропускане на празни плочки
    const px = ctx.getImageData(0, 0, w, h).data;
    let dark = 0;
    for (let i = 0; i < px.length; i += 16) if (px[i] < 160) dark++;
    const ink = dark / (px.length / 16);
    const url = c.toDataURL(mime, 0.85);
    return { mimeType: mime, data: url.slice(url.indexOf(",") + 1), ink };
  }

  // Разделя плочките на до MAX_PARTS вертикални ивици (поредни колони) с приблизително
  // равен брой непразни плочки. Всяка ивица получава и прегледа на целия лист.
  function splitParts(images) {
    const overview = images.find((x) => x.overview);
    const tiles = images.filter((x) => !x.overview);
    const cols = [...new Set(tiles.map((t) => t.tile.c))].sort((a, b) => a - b);
    const count = Math.min(MAX_PARTS, cols.length, Math.floor(tiles.length / MIN_TILES_PER_PART));
    if (count < 2) return [{ x0: 0, x1: 100, images }];
    const groups = [];
    let cur = [];
    let done = 0;
    cols.forEach((c, i) => {
      const n = tiles.filter((t) => t.tile.c === c).length;
      cur.push(c);
      done += n;
      const left = cols.length - i - 1;
      const need = count - groups.length - 1; // колко ивици още трябват след тази
      if (need > 0 && (done >= (tiles.length * (groups.length + 1)) / count || left === need)) {
        groups.push(cur);
        cur = [];
      }
    });
    if (cur.length) groups.push(cur);
    return groups.map((g) => {
      const ts = tiles.filter((t) => g.includes(t.tile.c));
      return {
        x0: Math.min(...ts.map((t) => t.tile.x0)),
        x1: Math.max(...ts.map((t) => t.tile.x1)),
        images: [overview, ...ts].filter(Boolean),
      };
    });
  }

  // Новият Worker обявява "extract-parts" на GET /. По-стар Worker (преди `npx wrangler deploy`)
  // не разбира частите – тогава листът се праща както преди, с една заявка.
  async function workerSupportsParts() {
    const url = String(window.APP_CONFIG?.WORKER_URL || "").replace(/\/$/, "");
    if (!url || url.startsWith("__")) return false;
    try {
      const r = await fetch(url + "/", { method: "GET" });
      const j = await r.json();
      return Array.isArray(j.features) && j.features.includes("extract-parts");
    } catch {
      return false;
    }
  }

  const strip = (images) => images.map(({ ink, tile, ...x }) => x);

  async function askPart(part, i, count) {
    const body = { images: strip(part.images), notes: st.notes || "" };
    if (count > 1) body.part = { index: i, count, x0: Math.max(0, Math.floor(part.x0)), x1: Math.min(100, Math.ceil(part.x1)) };
    const res = await app().api("/api/extract", { body });
    // Worker-ът отговаря веднага и праща резултата накрая, затова грешките на Gemini
    // идват в самия отговор ({ error }), а не като HTTP статус.
    if (res.error) throw new Error(res.error);
    if (!Array.isArray(res.panels)) throw new Error("Отговорът от сървъра е непълен (връзката вероятно е прекъсната). Опитайте отново.");
    return res;
  }

  async function extract() {
    if (!st.pdf) return;
    $("dgSend").disabled = true;
    try {
      const { images, skipped, size } = await renderTiles();
      const canSplit = await workerSupportsParts();
      const parts = canSplit ? splitParts(images) : [{ x0: 0, x1: 100, images }];
      const count = parts.length;
      // При нов опит за същия лист пращаме само частите, които не са минали.
      const sig = [st.file?.name, st.file?.size, st.pageNo, st.rotation, st.notes || "", ...parts.map((p) => `${p.x0.toFixed(1)}-${p.x1.toFixed(1)}:${p.images.length}`)].join("|");
      if (!st.parts || st.parts.sig !== sig) st.parts = { sig, results: [] };
      const results = st.parts.results;
      const todo = parts.map((p, i) => i).filter((i) => !results[i]);
      const cached = count - todo.length;
      const info = `${images.length - 1} плочки (${(size / 1024 / 1024).toFixed(1)} MB${skipped ? `, ${skipped} празни пропуснати` : ""})`;
      const t0 = Date.now();
      let ready = cached;
      const progress = () =>
        setStatus(
          count > 1
            ? `Изпращам ${info} към Gemini като ${count} паралелни заявки (ивици на листа). Готови ${ready} от ${count}${cached ? ` (${cached} от предишния опит)` : ""}… Обикновено отнема 30–60 секунди.`
            : `Изпращам ${info} към Gemini. Обикновено отнема 30–120 секунди…`,
          true,
        );
      progress();
      const timer = setInterval(progress, 5000);
      const errors = [];
      try {
        await Promise.all(
          todo.map(async (i) => {
            try {
              results[i] = await askPart(parts[i], i, count);
            } catch (err) {
              // един бърз повторен опит само за тази част (напр. временно претоварване)
              if (/401|сесията/i.test(err.message)) throw err;
              try {
                results[i] = await askPart(parts[i], i, count);
              } catch (err2) {
                errors.push(err2);
                return;
              }
            }
            ready++;
            progress();
          }),
        );
      } finally {
        clearInterval(timer);
      }
      if (errors.length) {
        const e = errors[0];
        e.partial = count > 1 ? ` Готови са ${count - errors.length} от ${count} части – при нов опит ще се изпратят само останалите ${errors.length}.` : "";
        throw e;
      }

      let data;
      if (count > 1) {
        data = core.mergeParts(parts.map((p, i) => ({ x0: p.x0, x1: p.x1, data: results[i] })));
      } else {
        const { usage, part, ...d } = results[0];
        data = d;
      }
      const usage = results.reduce(
        (a, r) => {
          const u = r.usage || {};
          if (u.model && !a.models.includes(u.model)) a.models.push(u.model);
          a.promptTokens += u.promptTokens || 0;
          a.outputTokens += u.outputTokens || 0;
          return a;
        },
        { models: [], promptTokens: 0, outputTokens: 0 },
      );
      usage.model = usage.models.join(", ");
      st.usage = usage;
      st.parts = null;
      const merged = data.merge;
      delete data.merge;
      setExtraction(data);
      setStatus(
        `Готово за ${Math.round((Date.now() - t0) / 1000)} с${count > 1 ? ` (${count} паралелни заявки${merged?.duplicates ? `, ${merged.duplicates} повторени апарата от застъпванията са обединени` : ""})` : ""}.` +
          ` Модел ${usage.model || "?"}, ${usage.promptTokens.toLocaleString("bg-BG")} входни и ${usage.outputTokens.toLocaleString("bg-BG")} изходни токена.` +
          " Прегледайте разчетените апарати и поправете, ако е нужно.",
      );
    } catch (err) {
      console.error(err);
      const busy = /претоварен|лимит|прекъсна|100 секунди|непълен/i.test(err.message);
      setStatus("Грешка: " + err.message + (err.partial || "") + (busy ? " Бутонът „Разчети с AI“ е готов за нов опит; плочките ще се подготвят отново." : ""));
    } finally {
      $("dgSend").disabled = false;
    }
  }

  // ------------------------------------------------------------ 2. Анализ и резултати

  function setExtraction(data) {
    st.extraction = data;
    st.panel = 0;
    recompute();
    $("resultCard").hidden = false;
    $("resultCard").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function recompute() {
    st.result = core.analyze(st.extraction);
    if (st.panel >= st.result.panels.length) st.panel = 0;
    renderResults();
  }

  const TABS = [
    ["checks", "Проверки"],
    ["devices", "Апарати (редакция)"],
    ["bom", "Спецификация"],
    ["terminals", "Клеми"],
    ["wires", "Проводници"],
    ["labels", "Табелки"],
    ["layout", "Разположение"],
    ["wiring", "Монтажна схема"],
    ["kss", "КСС"],
  ];

  function renderResults() {
    const r = st.result;
    if (!r.panels.length) {
      $("dgResult").innerHTML = `<p class="error">AI не откри табла в листа.</p>${issuesHtml(r.issues)}`;
      return;
    }
    $("dgPanels").innerHTML = r.panels.map((p, i) => `<button class="btn small ${i === st.panel ? "primary" : "ghost"}" data-panel="${i}">${esc(p.panel.id)}</button>`).join(" ");
    $("dgTabs").innerHTML = TABS.map(([k, l]) => `<button class="tab ${k === st.tab ? "active" : ""}" data-tab="${k}">${l}</button>`).join("");
    const P = r.panels[st.panel];
    let html = "";
    switch (st.tab) {
      case "checks":
        html = checksHtml(P, r);
        break;
      case "devices":
        html = devicesHtml(P);
        break;
      case "bom":
        html = table(["Раздел", "Описание", "Мярка", "К-во"], P.bom.map((l) => [l.group, l.description, l.unit, numBg(l.qty)]));
        break;
      case "terminals":
        html = terminalsHtml(P);
        break;
      case "wires":
        html = `<p class="muted small">Вътрешно окабеляване: ${P.wires.length} проводника, ≈ ${numBg(P.wires.reduce((a, w) => a + w.length, 0))} м. Дължините са ориентировъчни (по разположението + 20%).</p>` +
          table(["№", "От", "До", "Проводник", "Цвят", "Сечение, мм²", "Дължина, м", "Бележка"], P.wires.map((w) => [w.no, w.from, w.to, w.conductor, w.color, numBg(w.size), numBg(w.length), w.note]));
        break;
      case "labels":
        html = table(["Апарат", "Вид", "Текст", "Размер"], P.labels.map((l) => [l.device, l.kind, l.text, l.size]));
        break;
      case "layout":
        html = `<p>${esc(P.layout.enclosure)}${P.layout.note ? `<br><span class="muted">${esc(P.layout.note)}</span>` : ""}</p><div class="svgbox">${core.svgLayout(P.panel, P.layout)}</div>`;
        break;
      case "wiring":
        html = core.svgWiring(P.panel, P.layout).map((s) => `<div class="svgbox wide">${s}</div>`).join("");
        break;
      case "kss":
        html = kssHtml(P);
        break;
    }
    $("dgResult").innerHTML = html;
  }

  function issuesHtml(list) {
    if (!list || !list.length) return "";
    return `<h4>Бележки от AI при разчитането</h4><ul>${list.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
  }

  function checksHtml(P, r) {
    const p = P.panel;
    const c = P.checks;
    const cs = p.devices.filter((d) => d.circuit);
    return `<div class="meta-grid">
        <div><label>Табло</label>${esc(p.id)} ${esc(p.name)}</div>
        <div><label>Монтаж</label>${esc(p.mounting || "не е указан")}</div>
        <div><label>Захранване</label>${esc(p.incomingCable)} ${esc(p.incomingSource)}</div>
        <div><label>Апарати / изводи</label>${p.devices.length} / ${cs.length}</div>
        <div><label>Шкаф</label>${esc(P.layout.enclosure)}</div>
        <div><label>Модули</label>${P.layout.modules} заети от ${P.layout.capacity}</div>
      </div>
      <h4>Автоматични проверки (${c.length})</h4>
      ${c.length ? `<ul class="checks">${c.map((x) => `<li class="${x.level}">${esc(x.text)}</li>`).join("")}</ul>` : "<p>Няма открити несъответствия.</p>"}
      ${issuesHtml(r.issues)}`;
  }

  const DEV_COLS = [
    ["ref", "Реф."], ["parent", "Захранва се от"], ["kind", "Вид"], ["model", "Модел"], ["poles", "Полюси"], ["curve", "Крива"],
    ["ratedA", "In, A"], ["sensitivityMa", "IΔn, mA"], ["rcdType", "Тип ДТЗ"], ["c.id", "Извод"], ["c.consumer", "Консуматор"],
    ["c.phase", "Фаза"], ["c.cable", "Кабел"], ["c.lamps", "Лампи"], ["c.sockets", "Контакти"], ["c.powerKW", "kW"], ["confidence", "Сигурност"],
  ];

  function devicesHtml(P) {
    const raw = st.extraction.panels[st.panel];
    const rows = raw.devices.map((d, i) => `<tr class="${d.confidence === "low" ? "low" : ""}">${DEV_COLS.map(([k]) => {
      const v = k.startsWith("c.") ? (d.circuit || {})[k.slice(2)] : d[k];
      return `<td><input data-dev="${i}" data-k="${k}" value="${esc(v ?? "")}" /></td>`;
    }).join("")}<td><button class="btn danger" data-deldev="${i}" title="Изтрий">✕</button></td></tr>`).join("");
    return `<p class="muted small">Тук се поправят грешките в разчитането. Всяка промяна веднага преизчислява спецификациите, клемите, проводниците, чертежите и КСС.
      Вид: mcb (автомат), rcd (ДТЗ), mccb (мощностен), spd (катоден отводител), switch, fuse, contactor. Полюси: 1P, 1P+N, 2P, 3P, 3P+N, 4P.</p>
      <div class="table-wrap"><table class="grid"><thead><tr>${DEV_COLS.map(([, l]) => `<th>${l}</th>`).join("")}<th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <button class="btn link" data-adddev>+ Добави апарат</button>`;
  }

  function terminalsHtml(P) {
    const T = P.terminals;
    return `<p class="muted small">Клемите на изводите са групирани по ДТЗ: първо фазовите, после нулевите (свързани с мостче), после PE. ${T.list.length} клеми, ${T.bridges.length} мостчета.</p>` +
      table(["Клема", "Проводник", "Сечение, мм²", "Извод", "Апарат", "Поле", "Мостче"], T.list.map((x) => [x.tag, x.conductor, numBg(x.size), x.circuit, x.device, x.field, x.bridgeGroup ? "№" + x.bridgeGroup : ""]));
  }

  function kssLines(P, brand) {
    return core.kss(P.bom, brand, catalog);
  }

  function kssHtml(P) {
    const brands = Object.entries(catalog.BRANDS);
    const totals = brands.map(([k, b]) => {
      const all = st.result.panels.reduce((a, p) => a + kssLines(p, k).reduce((s, l) => s + l.qty * l.unitPrice, 0), 0);
      return [b.name, money(all)];
    });
    const lines = kssLines(P, st.brand);
    const total = lines.reduce((a, l) => a + l.qty * l.unitPrice, 0);
    return `<div class="kss-head">
        <label>Марка на апаратурата:
          <select id="dgBrand">${brands.map(([k, b]) => `<option value="${k}" ${k === st.brand ? "selected" : ""}>${b.name}</option>`).join("")}</select>
        </label>
        <div class="muted small">Цени в EUR без ДДС от <code>frontend/catalog.js</code>. Ред със * е оценка – сложете своите доставни цени в този файл.</div>
      </div>
      <h4>Сравнение (всички табла, без ДДС)</h4>${table(["Марка", "Общо"], totals)}
      <h4>${esc(P.panel.id)} – ${esc(catalog.BRANDS[st.brand].name)}</h4>` +
      table(["Раздел", "Описание", "Кат. №", "Мярка", "К-во", "Ед. цена", "Сума", "Източник"],
        lines.map((l) => [l.group, l.priceDesc, l.article, l.unit, numBg(l.qty), money(l.unitPrice) + (l.estimate ? " *" : ""), money(l.qty * l.unitPrice), l.source || (l.estimate ? "оценка" : "")])) +
      `<p class="totals-line"><strong>Общо ${esc(P.panel.id)}: ${money(total)}</strong> без ДДС</p>`;
  }

  function table(head, rows) {
    return `<div class="table-wrap"><table class="grid"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }

  // ------------------------------------------------------------ 3. Изтегляне

  function csvFor(P, tab) {
    const rows = [];
    switch (tab) {
      case "bom":
      case "checks":
        rows.push(["Раздел", "Описание", "Мярка", "К-во"], ...P.bom.map((l) => [l.group, l.description, l.unit, numBg(l.qty)]));
        break;
      case "terminals":
        rows.push(["Клема", "Проводник", "Сечение мм2", "Извод", "Апарат", "Поле", "Мостче"], ...P.terminals.list.map((x) => [x.tag, x.conductor, numBg(x.size), x.circuit, x.device, x.field, x.bridgeGroup || ""]));
        break;
      case "wires":
        rows.push(["№", "От", "До", "Проводник", "Цвят", "Сечение мм2", "Дължина м", "Бележка"], ...P.wires.map((w) => [w.no, w.from, w.to, w.conductor, w.color, numBg(w.size), numBg(w.length), w.note]));
        break;
      case "labels":
        rows.push(["Апарат", "Вид", "Текст", "Размер"], ...P.labels.map((l) => [l.device, l.kind, l.text, l.size]));
        break;
      case "kss":
        rows.push(["Раздел", "Описание", "Кат. №", "Мярка", "К-во", "Ед. цена EUR", "Сума EUR", "Източник"], ...kssLines(P, st.brand).map((l) => [l.group, l.priceDesc, l.article, l.unit, numBg(l.qty), numBg(l.unitPrice), numBg(l.qty * l.unitPrice), l.source || (l.estimate ? "оценка" : "")]));
        break;
      default:
        rows.push(["Реф.", "Захранва се от", "Описание", "Извод", "Консуматор", "Фаза", "Кабел", "kW"], ...P.panel.devices.map((d) => [d.ref, d.parent, core.describe(d), d.circuit?.id || "", d.circuit?.consumer || "", d.circuit?.phase || "", d.circuit?.cable || "", d.circuit ? numBg(d.circuit.powerKW) : ""]));
    }
    // ; и BOM – Excel с български настройки го отваря директно
    return "﻿" + rows.map((r) => r.map((c) => {
      const s = String(c ?? "");
      return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(";")).join("\r\n");
  }

  function save(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]+/g, "_").replace(/Т/g, "T");
  const latinId = (s) => safe(String(s).replace(/Т/g, "T").replace(/[А-Яа-я]/g, ""));

  function pdfReport() {
    if (!window.pdfMake) throw new Error("Библиотеката за PDF не е заредена.");
    const r = st.result;
    const brands = Object.entries(catalog.BRANDS);
    const T = (head, rows, widths) => ({
      table: { headerRows: 1, widths: widths || head.map(() => "auto"), body: [head.map((h) => ({ text: h, bold: true, fillColor: "#1f3a64", color: "#fff" })), ...rows.map((row) => row.map((c) => String(c ?? "")))] },
      layout: { hLineColor: () => "#c9d1dd", vLineColor: () => "#c9d1dd", hLineWidth: () => 0.5, vLineWidth: () => 0.5 },
      fontSize: 7.5,
      margin: [0, 0, 0, 10],
    });
    const content = [
      { text: "Разчитане на еднолинейна схема – спецификации, чертежи и КСС", style: "title" },
      { text: [r.drawing.title, r.drawing.number, r.drawing.project].filter(Boolean).join(" · "), style: "muted" },
      { text: `Файл: ${st.file?.name || ""}. Генерирано на ${new Date().toLocaleString("bg-BG")}. Данните са извлечени с AI и проверени от потребителя; количествата и чертежите са изчислени детерминирано.`, style: "muted", margin: [0, 2, 0, 10] },
      { text: "Сравнение на КСС по марки (всички табла, EUR без ДДС)", style: "h2" },
      T(["Марка", "Общо"], brands.map(([k, b]) => [b.name, money(r.panels.reduce((a, p) => a + kssLines(p, k).reduce((s, l) => s + l.qty * l.unitPrice, 0), 0))]), ["*", 120]),
    ];
    if (r.issues?.length) content.push({ text: "Бележки от AI при разчитането", style: "h2" }, { ul: r.issues, fontSize: 8 });
    for (const P of r.panels) {
      const p = P.panel;
      content.push({ text: `${p.id} ${p.name}`, style: "h1", pageBreak: "before" });
      content.push({ text: `${P.layout.enclosure}. Захранване: ${p.incomingCable} ${p.incomingSource}`, margin: [0, 0, 0, 6] });
      content.push({ text: "Проверки", style: "h2" }, P.checks.length ? { ul: P.checks.map((c) => c.text), fontSize: 8 } : { text: "Няма открити несъответствия." });
      content.push({ text: "1. Спецификация на оборудването", style: "h2" }, T(["Раздел", "Описание", "Мярка", "К-во"], P.bom.map((l) => [l.group, l.description, l.unit, numBg(l.qty)]), [80, "*", 35, 40]));
      content.push({ text: "Клеми", style: "h2" }, T(["Клема", "Пр.", "мм²", "Извод", "Апарат", "Мостче"], P.terminals.list.map((x) => [x.tag, x.conductor, numBg(x.size), x.circuit, x.device, x.bridgeGroup ? "№" + x.bridgeGroup : ""]), [45, 30, 30, "*", 40, 40]));
      content.push({ text: "2. Списък на проводниците", style: "h2" }, T(["№", "От", "До", "Пр.", "Цвят", "мм²", "м", "Бележка"], P.wires.map((w) => [w.no, w.from, w.to, w.conductor, w.color, numBg(w.size), numBg(w.length), w.note]), [20, 70, 70, 25, 55, 25, 25, "*"]));
      content.push({ text: "3. Обозначителни табелки", style: "h2" }, T(["Апарат", "Вид", "Текст", "Размер"], P.labels.map((l) => [l.device, l.kind, l.text, l.size]), [35, 40, "*", 80]));
      content.push({ text: "5. Разположение на апаратурата", style: "h2", pageBreak: "before" }, { svg: core.svgLayout(p, P.layout), fit: [515, 680] });
      core.svgWiring(p, P.layout, 16).forEach((svg, i) => {
        content.push({ text: `4. Монтажна схема – лист ${i + 1}`, style: "h2", pageBreak: "before", pageOrientation: "landscape" }, { svg, fit: [760, 480] });
      });
      for (const [k, b] of brands) {
        const lines = kssLines(P, k);
        content.push({ text: `6. КСС ${p.id} – ${b.name} (EUR без ДДС)`, style: "h2", pageBreak: "before", pageOrientation: "portrait" });
        content.push(T(["Описание", "Кат. №", "Мярка", "К-во", "Ед. цена", "Сума"], lines.map((l) => [l.priceDesc, l.article, l.unit, numBg(l.qty), numBg(l.unitPrice) + (l.estimate ? " *" : ""), numBg(l.qty * l.unitPrice)]), ["*", 70, 30, 35, 45, 50]));
        content.push({ text: `Общо: ${money(lines.reduce((a, l) => a + l.qty * l.unitPrice, 0))} без ДДС. * – оценка, да се потвърди с доставчика.`, bold: true });
      }
    }
    return {
      pageSize: "A4",
      pageMargins: [36, 36, 36, 40],
      defaultStyle: { font: "Roboto", fontSize: 9 },
      styles: { title: { fontSize: 15, bold: true, color: "#1f3a64" }, h1: { fontSize: 13, bold: true, color: "#1f3a64", margin: [0, 0, 0, 6] }, h2: { fontSize: 10.5, bold: true, margin: [0, 8, 0, 4] }, muted: { fontSize: 8, color: "#666" } },
      footer: (page, pages) => ({ text: `стр. ${page} от ${pages}`, alignment: "center", fontSize: 7, color: "#999" }),
      content,
    };
  }

  function toOffer() {
    const r = st.result;
    const b = catalog.BRANDS[st.brand];
    // Позициите идват само от количествената сметка по разчетените апарати (DiagramCore.offer).
    const built = core.offer(r, st.brand, catalog);
    const sections = built.sections.map((s) => ({ name: s.name, items: s.items.map(({ estimate, ...it }) => it) }));
    // труд по нормите от catalog.js
    const L = catalog.LABOUR;
    const labour = r.panels.map((P) => {
      const h = (P.layout.modules * L.minutesPerModule + P.wires.length * L.minutesPerWire + P.terminals.list.length * L.minutesPerTerminal) / 60 + L.testingHours;
      return { description: `Сглобяване, окабеляване, маркиране и изпитване на табло ${P.panel.id}`, unit: "ч.", quantity: Math.ceil(h), unitPrice: L.hourly };
    });
    sections.push({ name: "Труд", items: labour });
    app().setOffer({
      title: `Оферта за доставка и сглобяване на разпределителни табла ${r.panels.map((p) => p.panel.id).join(", ")}`,
      projectName: r.drawing.project || r.drawing.title || "",
      summary: `Офертата е изготвена по еднолинейна схема ${r.drawing.number || ""} с апаратура ${b.name}. Количествата са изчислени автоматично от разчетената схема.`,
      sections,
      assumptions: [
        "Количествата са преброени от разчетената еднолинейна схема (апарат по апарат); цените са ориентировъчни от ценоразписа на фирмата.",
        ...built.substitutions,
        ...r.panels.flatMap((P) => P.checks.filter((c) => c.level === "warn" && !/не е стандартен номинален ток/.test(c.text)).map((c) => `${P.panel.id}: ${c.text}`)),
      ],
      exclusions: ["Външни кабели и монтаж на обект", "Проектиране и съгласуване"],
    });
    $("offerCard").hidden = false;
    $("offerCard").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // ------------------------------------------------------------ Събития

  function bind() {
    $("dgRotL").addEventListener("click", () => ((st.rotation = (st.rotation + 270) % 360), renderPreview()));
    $("dgRotR").addEventListener("click", () => ((st.rotation = (st.rotation + 90) % 360), renderPreview()));
    $("dgPage").addEventListener("change", (e) => {
      const n = Math.max(1, Math.min(st.pdf?.numPages || 1, +e.target.value || 1));
      selectPage(n, true);
    });
    $("dgSend").addEventListener("click", extract);
    $("dgLoadJson").addEventListener("change", async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        $("diagramCard").hidden = false;
        setExtraction(data);
        setStatus(`Заредени са данни от ${f.name} (без заявка към AI).`);
      } catch (err) {
        toast("Невалиден JSON: " + err.message);
      }
      e.target.value = "";
    });
    $("dgPanels").addEventListener("click", (e) => {
      const b = e.target.closest("[data-panel]");
      if (!b) return;
      st.panel = +b.dataset.panel;
      renderResults();
    });
    $("dgTabs").addEventListener("click", (e) => {
      const b = e.target.closest("[data-tab]");
      if (!b) return;
      st.tab = b.dataset.tab;
      renderResults();
    });
    const res = $("dgResult");
    res.addEventListener("change", (e) => {
      const el = e.target;
      if (el.id === "dgBrand") {
        st.brand = el.value;
        renderResults();
        return;
      }
      if (el.dataset.dev === undefined) return;
      const d = st.extraction.panels[st.panel].devices[+el.dataset.dev];
      const k = el.dataset.k;
      const numeric = ["ratedA", "sensitivityMa", "c.lamps", "c.sockets", "c.powerKW"].includes(k);
      const v = numeric ? parseFloat(String(el.value).replace(",", ".")) || 0 : el.value.trim();
      if (k.startsWith("c.")) {
        d.circuit = d.circuit || { id: "" };
        d.circuit[k.slice(2)] = v;
      } else d[k] = v;
      recompute();
    });
    res.addEventListener("click", (e) => {
      const del = e.target.closest("[data-deldev]");
      const add = e.target.closest("[data-adddev]");
      const devs = st.extraction.panels[st.panel].devices;
      if (del) {
        devs.splice(+del.dataset.deldev, 1);
        recompute();
      } else if (add) {
        devs.push({ ref: "D" + (devs.length + 1), parent: "", kind: "mcb", model: "", poles: "1P", curve: "C", ratedA: 16, circuit: { id: "" }, confidence: "high" });
        recompute();
      }
    });
    $("dgCsv").addEventListener("click", () => {
      const P = st.result.panels[st.panel];
      save(new Blob([csvFor(P, st.tab)], { type: "text/csv;charset=utf-8" }), `${latinId(P.panel.id)}_${st.tab}.csv`);
    });
    $("dgJson").addEventListener("click", () => save(new Blob([JSON.stringify(st.extraction, null, 1)], { type: "application/json" }), "razchetena_shema.json"));
    $("dgPdf").addEventListener("click", async () => {
      try {
        await window.pdfMake.createPdf(pdfReport()).download("Tabla_specifikacii_KSS.pdf");
      } catch (err) {
        console.error(err);
        toast("Грешка при PDF: " + err.message);
      }
    });
    $("dgOffer").addEventListener("click", toOffer);
  }

  bind();
  window.DiagramUI = { start, setExtraction, state: st, pdfReport };
})();
