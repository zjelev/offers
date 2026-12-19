/* Генератор на оферти за ел. табла – логика на страницата. */
(() => {
  "use strict";

  const CFG = window.APP_CONFIG || {};
  const WORKER_URL = String(CFG.WORKER_URL || "").replace(/\/$/, "");
  const COMPANY = CFG.COMPANY || {};
  const VAT = typeof CFG.VAT_RATE === "number" ? CFG.VAT_RATE : 0.2;
  const CUR = CFG.CURRENCY || "€";
  const MAX_FILE = 20 * 1024 * 1024;
  const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

  const $ = (id) => document.getElementById(id);

  const state = {
    token: null,
    file: null,
    contents: [], // история на разговора във формата на Gemini
    offer: null,
    busy: false,
  };

  // ------------------------------------------------------------ Помощни

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function money(n) {
    const v = Number.isFinite(n) ? n : 0;
    return v.toLocaleString("bg-BG", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + CUR;
  }

  function num(v) {
    const n = parseFloat(String(v).replace(/\s/g, "").replace(",", "."));
    return Number.isFinite(n) ? n : 0;
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function today() {
    return new Date().toLocaleDateString("bg-BG");
  }

  function offerNumber() {
    const d = new Date();
    const p = (x) => String(x).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  let toastTimer;
  function toast(text) {
    const t = $("toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }

  function saveBlob(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // Имената на файловете са на латиница – някои браузъри не приемат кирилица при изтегляне.
  const TRANSLIT = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sht", ъ: "a", ь: "y", ю: "yu", я: "ya" };
  function latin(s) {
    return [...String(s)]
      .map((ch) => {
        const l = TRANSLIT[ch.toLowerCase()];
        if (l === undefined) return ch;
        return ch === ch.toLowerCase() ? l : l.charAt(0).toUpperCase() + l.slice(1);
      })
      .join("");
  }

  function fileBase() {
    const o = state.offer;
    const client = latin(o?.clientName || "").replace(/[^A-Za-z0-9 _-]+/g, "").trim().slice(0, 40);
    return `Oferta_${o?.number || offerNumber()}${client ? "_" + client.replace(/\s+/g, "_") : ""}`;
  }

  // ------------------------------------------------------------ API

  async function api(path, { body, headers = {}, raw = false } = {}) {
    if (!WORKER_URL || WORKER_URL.startsWith("__")) {
      throw new Error("Не е зададен адрес на Worker-а (WORKER_URL в config.js).");
    }
    const h = { ...headers };
    if (state.token) h.Authorization = `Bearer ${state.token}`;
    if (!raw) h["Content-Type"] = "application/json";

    let res;
    try {
      res = await fetch(WORKER_URL + path, { method: "POST", headers: h, body: raw ? body : JSON.stringify(body) });
    } catch {
      throw new Error("Няма връзка със сървъра (Worker). Проверете интернет връзката и WORKER_URL / ALLOWED_ORIGIN.");
    }
    let data = {};
    try {
      data = await res.json();
    } catch {}
    if (res.status === 401 && path !== "/api/login") {
      logout();
      throw new Error(data.error || "Сесията е изтекла. Моля, влезте отново.");
    }
    if (!res.ok) throw new Error(data.error || `Грешка ${res.status}`);
    return data;
  }

  // ------------------------------------------------------------ Вход

  function showApp() {
    $("loginView").hidden = true;
    $("appView").hidden = false;
    $("logoutBtn").hidden = false;
  }

  function logout() {
    state.token = null;
    sessionStorage.removeItem("offers_token");
    $("appView").hidden = true;
    $("loginView").hidden = false;
    $("logoutBtn").hidden = true;
    $("password").value = "";
    $("password").focus();
  }

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.submitter || e.target.querySelector("button");
    $("loginError").hidden = true;
    btn.disabled = true;
    try {
      const data = await api("/api/login", { body: { password: $("password").value } });
      state.token = data.token;
      sessionStorage.setItem("offers_token", JSON.stringify({ token: data.token, exp: data.expiresAt }));
      showApp();
    } catch (err) {
      $("loginError").textContent = err.message;
      $("loginError").hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  $("logoutBtn").addEventListener("click", logout);

  // ------------------------------------------------------------ Файл

  function setFile(file) {
    if (!file) return;
    const name = file.name.toLowerCase();
    const isPdf = name.endsWith(".pdf") || file.type === "application/pdf";
    const isDocx = name.endsWith(".docx") || file.type === DOCX_MIME;
    if (!isPdf && !isDocx) {
      toast(name.endsWith(".doc") ? "Старият формат .doc не се поддържа – запишете файла като .docx или PDF." : "Поддържат се само .docx и .pdf файлове.");
      return;
    }
    if (file.size > MAX_FILE) {
      toast("Файлът е по-голям от 20 MB.");
      return;
    }
    state.file = file;
    $("fileName").textContent = `${file.name} (${(file.size / 1024).toFixed(0)} KB)`;
    $("fileName").hidden = false;
    $("analyzeBtn").disabled = false;
  }

  $("fileInput").addEventListener("change", (e) => setFile(e.target.files[0]));
  const dz = $("dropzone");
  ["dragenter", "dragover"].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.add("drag");
    }),
  );
  ["dragleave", "drop"].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.remove("drag");
    }),
  );
  dz.addEventListener("drop", (e) => setFile(e.dataTransfer.files[0]));

  // Word -> текст (таблиците се запазват като редове с "|")
  async function docxToText(file) {
    if (!window.mammoth) throw new Error("Библиотеката за Word не е заредена.");
    const { value: html } = await window.mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
    const doc = new DOMParser().parseFromString(html, "text/html");
    const out = [];
    const walk = (node) => {
      for (const el of node.children) {
        const tag = el.tagName;
        if (tag === "TABLE") {
          for (const tr of el.querySelectorAll("tr")) {
            const cells = [...tr.children].map((td) => td.textContent.replace(/\s+/g, " ").trim());
            out.push("| " + cells.join(" | ") + " |");
          }
          out.push("");
        } else if (/^H[1-6]$/.test(tag)) {
          out.push("", "#".repeat(+tag[1]) + " " + el.textContent.trim());
        } else if (tag === "UL" || tag === "OL") {
          for (const li of el.children) out.push("- " + li.textContent.trim());
        } else if (tag === "P") {
          const t = el.textContent.trim();
          if (t) out.push(t);
        } else {
          walk(el);
        }
      }
    };
    walk(doc.body);
    const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!text) throw new Error("Word файлът изглежда празен.");
    return text;
  }

  function mode() {
    return document.querySelector('input[name="mode"]:checked')?.value || "offer";
  }
  document.querySelectorAll('input[name="mode"]').forEach((r) =>
    r.addEventListener("change", () => {
      const dg = mode() === "diagram";
      $("analyzeBtn").textContent = dg ? "Покажи листа за разчитане" : "Анализирай и подготви оферта";
      $("jsonLoad").hidden = !dg;
      $("notes").placeholder = dg
        ? "Напр. на листа има 2 табла; кабелите са СВТ; таблото е за вграждане."
        : "Напр. клиентът предпочита Schneider Electric; включи монтаж на обект в Пловдив.";
    }),
  );

  $("analyzeBtn").addEventListener("click", async () => {
    if (!state.file || state.busy) return;
    const file = state.file;
    const notes = $("notes").value.trim();
    if (mode() === "diagram") {
      if (!(file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf")) {
        toast("Еднолинейната схема трябва да е PDF.");
        return;
      }
      window.DiagramUI.start(file, notes);
      return;
    }
    setBusy(true);
    $("diagramCard").hidden = true;
    $("resultCard").hidden = true;
    $("chatCard").hidden = false;
    $("messages").innerHTML = "";
    $("offerCard").hidden = true;
    state.contents = [];
    state.offer = null;
    addMessage("me", `Спецификация: ${file.name}${notes ? "\nУказания: " + notes : ""}`);
    const typing = addTyping("Чета спецификацията…");

    try {
      const parts = [];
      if (file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf") {
        const up = await api("/api/upload", {
          raw: true,
          body: file,
          headers: { "Content-Type": "application/pdf", "X-File-Name": encodeURIComponent(file.name) },
        });
        parts.push({ fileData: { mimeType: up.mimeType, fileUri: up.fileUri } });
      } else {
        const text = await docxToText(file);
        parts.push({ text: `Съдържание на спецификацията (файл „${file.name}“):\n\n${text}` });
      }
      parts.push({
        text:
          "Изготви търговска оферта по приложената спецификация. Ако нещо важно липсва, първо задай уточняващи въпроси." +
          (notes ? `\nДопълнителни указания: ${notes}` : ""),
      });
      typing.remove();
      await sendTurn({ role: "user", parts });
    } catch (err) {
      typing.remove();
      addMessage("err", err.message);
    } finally {
      setBusy(false);
    }
  });

  // ------------------------------------------------------------ Чат

  function setBusy(b) {
    state.busy = b;
    $("analyzeBtn").disabled = b || !state.file;
    document.querySelectorAll("#chatForm button, .questions button").forEach((x) => (x.disabled = b));
  }

  function addMessage(kind, text) {
    const div = document.createElement("div");
    div.className = `msg ${kind}`;
    const who = { ai: "AI асистент", me: "Вие", err: "Грешка", warn: "Проверка на позициите" }[kind];
    div.innerHTML = `<div class="who">${who}</div>`;
    const body = document.createElement("div");
    body.textContent = text;
    div.appendChild(body);
    $("messages").appendChild(div);
    div.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return div;
  }

  function addTyping(text = "AI мисли…") {
    const div = document.createElement("div");
    div.className = "msg ai typing";
    div.innerHTML = `<span class="spinner"></span>${esc(text)}`;
    $("messages").appendChild(div);
    div.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return div;
  }

  async function sendTurn(content) {
    state.contents.push(content);
    const typing = addTyping();
    try {
      const res = await api("/api/chat", { body: { contents: state.contents } });
      state.contents.push({ role: "model", parts: [{ text: res.raw }] });
      typing.remove();
      handleReply(res);
    } catch (err) {
      typing.remove();
      state.contents.pop(); // позволява повторен опит
      addMessage("err", err.message);
      throw err;
    }
  }

  function handleReply(res) {
    const msg = addMessage("ai", res.message || "");
    if (res.status === "diagram") {
      // Еднолинейна схема: количествата се смятат с код от разчетените апарати, не от AI в чата.
      switchToDiagram();
    } else if (res.status === "questions" && Array.isArray(res.questions) && res.questions.length) {
      renderQuestions(msg, res.questions);
    } else if (res.offer) {
      setOffer(res.offer);
      const problems = lintOffer(state.offer);
      if (problems.length) {
        addMessage(
          "warn",
          "Позиции, които не могат да се поръчат в този вид – проверете ги преди изпращане:\n" + problems.map((p) => "• " + p).join("\n"),
        );
      }
      $("offerCard").hidden = false;
      $("offerCard").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function switchToDiagram() {
    const file = state.file;
    const isPdf = file && (file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf");
    if (!isPdf) {
      addMessage("warn", "Документът изглежда като еднолинейна схема, а режимът „Еднолинейна схема на табла“ приема само PDF. Качете схемата като PDF.");
      return;
    }
    const radio = document.querySelector('input[name="mode"][value="diagram"]');
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
    }
    toast("Това е еднолинейна схема – превключих на режим „Еднолинейна схема на табла“, където количествата се смятат от разчетените апарати.");
    window.DiagramUI.start(file, $("notes").value.trim());
  }

  // Проверка на офертата от чата: позиции, които не са един конкретен артикул.
  const MATERIAL_HINT = /прекъсвач|ДТЗ|дефектнотоков|контактор|шина|клем|маркировк|кабел|проводник|шкаф|табло|отводител|гребен|аксесоар/i;
  const SERVICE_HINT = /монтаж|изпитван|транспорт|доставка до|пуско|труд|проектиран|протокол|подсъединяване|опроводяване/i;
  function lintOffer(o) {
    const out = [];
    o.sections.forEach((s, si) =>
      s.items.forEach((it, ii) => {
        const no = `${si + 1}.${ii + 1}`;
        const d = it.description;
        if (/\b[BCDK]\s?\d+\s*\/\s*[BCDK]?\s?\d+\b/.test(d)) out.push(`${no}: алтернативни стойности („${d.match(/\b[BCDK]\s?\d+\s*\/\s*[BCDK]?\s?\d+\b/)[0]}“) – изберете една.`);
        const range = d.match(/\b\d+(?:[.,]\d+)?\s*A?\s*[-–]\s*\d+(?:[.,]\d+)?\s*A\b/);
        if (range && !/TMD\s*\d+-\d+/i.test(d)) out.push(`${no}: диапазон („${range[0]}“) вместо една стойност.`);
        if (/^(к-т|компл)/i.test(it.unit.trim()) && MATERIAL_HINT.test(d) && !SERVICE_HINT.test(d)) out.push(`${no}: материали като „комплект“ – разпишете ги по артикули и количества.`);
        if (/комплект/i.test(d) && MATERIAL_HINT.test(d) && !SERVICE_HINT.test(d) && !/^(к-т|компл)/i.test(it.unit.trim())) out.push(`${no}: „комплект“ материали в една позиция.`);
      }),
    );
    return out;
  }

  function renderQuestions(container, questions) {
    const box = document.createElement("form");
    box.className = "questions";
    box.innerHTML =
      questions
        .map(
          (q, i) => `<div class="q"><label for="q${i}-${state.contents.length}">${i + 1}. ${esc(q)}</label>
            <input id="q${i}-${state.contents.length}" data-q="${i}" placeholder="Вашият отговор" /></div>`,
        )
        .join("") +
      `<div class="q-actions">
         <button type="submit" class="btn primary small">Изпрати отговорите</button>
         <button type="button" class="btn ghost small" data-skip>Генерирай офертата без отговори</button>
       </div>`;
    container.appendChild(box);
    box.querySelector("input")?.focus();

    const submit = async (skip) => {
      if (state.busy) return;
      let text;
      if (skip) {
        text = "Не разполагам с повече информация. Направи разумни допускания, опиши ги и генерирай офертата.";
      } else {
        const answers = [...box.querySelectorAll("input[data-q]")].map((inp) => inp.value.trim());
        text =
          "Отговори на въпросите:\n" +
          questions.map((q, i) => `${i + 1}. ${q}\n   Отговор: ${answers[i] || "(няма отговор – направи разумно допускане)"}`).join("\n");
      }
      box.querySelectorAll("input, button").forEach((x) => (x.disabled = true));
      addMessage("me", skip ? "Генерирай офертата с разумни допускания." : text.replace(/^Отговори на въпросите:\n/, ""));
      setBusy(true);
      try {
        await sendTurn({ role: "user", parts: [{ text }] });
      } catch {
        box.querySelectorAll("input, button").forEach((x) => (x.disabled = false));
      } finally {
        setBusy(false);
      }
    };
    box.addEventListener("submit", (e) => {
      e.preventDefault();
      submit(false);
    });
    box.querySelector("[data-skip]").addEventListener("click", () => submit(true));
  }

  $("chatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("chatText").value.trim();
    if (!text || state.busy) return;
    if (!state.contents.length) {
      toast("Първо качете спецификация.");
      return;
    }
    $("chatText").value = "";
    addMessage("me", text);
    setBusy(true);
    try {
      await sendTurn({ role: "user", parts: [{ text }] });
    } catch {
      $("chatText").value = text;
    } finally {
      setBusy(false);
    }
  });

  $("chatText").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("chatForm").requestSubmit();
    }
  });

  // ------------------------------------------------------------ Оферта (редактор)

  function setOffer(o) {
    const prev = state.offer;
    state.offer = {
      number: prev?.number || offerNumber(),
      date: prev?.date || today(),
      title: o.title || "Оферта за доставка и монтаж на електрически табла",
      clientName: o.clientName || prev?.clientName || "",
      projectName: o.projectName || prev?.projectName || "",
      summary: o.summary || "",
      sections: (o.sections || []).map((s) => ({
        name: s.name || "",
        items: (s.items || []).map((it) => ({
          description: it.description || "",
          unit: it.unit || "бр.",
          quantity: num(it.quantity),
          unitPrice: round2(num(it.unitPrice)),
        })),
      })),
      assumptions: (o.assumptions || []).join("\n"),
      exclusions: (o.exclusions || []).join("\n"),
      deliveryTime: o.deliveryTime || "",
      paymentTerms: o.paymentTerms || "",
      warranty: o.warranty || "",
      validityDays: num(o.validityDays) || CFG.DEFAULT_VALIDITY_DAYS || 30,
    };
    renderOffer();
  }

  function totals(o) {
    const sectionSums = o.sections.map((s) => round2(s.items.reduce((a, it) => a + round2(it.quantity * it.unitPrice), 0)));
    const net = round2(sectionSums.reduce((a, b) => a + b, 0));
    const vat = round2(net * VAT);
    return { sectionSums, net, vat, gross: round2(net + vat) };
  }

  const META_FIELDS = [
    ["number", "Оферта №"],
    ["date", "Дата"],
    ["clientName", "Клиент"],
    ["projectName", "Обект / проект"],
    ["deliveryTime", "Срок за изпълнение"],
    ["paymentTerms", "Условия на плащане"],
    ["warranty", "Гаранция"],
    ["validityDays", "Валидност (дни)"],
  ];

  function renderOffer() {
    const o = state.offer;
    const t = totals(o);
    let html = `<label>Заглавие</label><input data-f="title" value="${esc(o.title)}" />`;
    html += `<div class="meta-grid">${META_FIELDS.map(
      ([k, l]) => `<div><label>${l}</label><input data-f="${k}" value="${esc(o[k])}" /></div>`,
    ).join("")}</div>`;
    html += `<label>Описание</label><textarea data-f="summary" rows="2">${esc(o.summary)}</textarea>`;

    html += `<h3>Позиции</h3>`;
    o.sections.forEach((s, si) => {
      html += `<div class="section">
        <div class="section-head">
          <input data-s="${si}" data-sf="name" value="${esc(s.name)}" placeholder="Име на раздела" />
          <button class="btn danger" data-del-section="${si}" title="Изтрий раздела">✕</button>
        </div>
        <table class="items"><thead><tr>
          <th class="idx">№</th><th>Описание</th><th class="unit">Мярка</th><th class="num">К-во</th>
          <th class="num">Ед. цена</th><th class="num">Сума</th><th></th></tr></thead><tbody>`;
      s.items.forEach((it, ii) => {
        html += `<tr>
          <td class="idx">${si + 1}.${ii + 1}</td>
          <td class="desc"><input data-s="${si}" data-i="${ii}" data-if="description" value="${esc(it.description)}" /></td>
          <td class="unit"><input data-s="${si}" data-i="${ii}" data-if="unit" value="${esc(it.unit)}" /></td>
          <td class="num"><input class="num" inputmode="decimal" data-s="${si}" data-i="${ii}" data-if="quantity" value="${it.quantity}" /></td>
          <td class="num"><input class="num" inputmode="decimal" data-s="${si}" data-i="${ii}" data-if="unitPrice" value="${it.unitPrice}" /></td>
          <td class="total" data-row-total="${si}-${ii}">${money(round2(it.quantity * it.unitPrice))}</td>
          <td><button class="btn danger" data-del-row="${si}-${ii}" title="Изтрий реда">✕</button></td>
        </tr>`;
      });
      html += `</tbody></table>
        <div class="section-head" style="justify-content:space-between">
          <button class="btn link" data-add-row="${si}">+ Добави ред</button>
          <div class="section-sum">Общо за раздела: <span data-section-total="${si}">${money(t.sectionSums[si])}</span></div>
        </div>
      </div>`;
    });
    html += `<button class="btn link" data-add-section>+ Добави раздел</button>`;

    html += `<div class="totals">
      <div><span>Общо без ДДС:</span><span data-total="net">${money(t.net)}</span></div>
      <div><span>ДДС ${Math.round(VAT * 100)}%:</span><span data-total="vat">${money(t.vat)}</span></div>
      <div class="grand"><span>Общо с ДДС:</span><span data-total="gross">${money(t.gross)}</span></div>
    </div>`;

    html += `<label>Допускания (по един на ред)</label><textarea data-f="assumptions" rows="3">${esc(o.assumptions)}</textarea>`;
    html += `<label>Не е включено (по едно на ред)</label><textarea data-f="exclusions" rows="3">${esc(o.exclusions)}</textarea>`;

    $("offerEditor").innerHTML = html;
  }

  function refreshTotals() {
    const o = state.offer;
    const t = totals(o);
    o.sections.forEach((s, si) => {
      s.items.forEach((it, ii) => {
        const cell = document.querySelector(`[data-row-total="${si}-${ii}"]`);
        if (cell) cell.textContent = money(round2(it.quantity * it.unitPrice));
      });
      const st = document.querySelector(`[data-section-total="${si}"]`);
      if (st) st.textContent = money(t.sectionSums[si]);
    });
    for (const k of ["net", "vat", "gross"]) document.querySelector(`[data-total="${k}"]`).textContent = money(t[k]);
  }

  $("offerEditor").addEventListener("input", (e) => {
    const el = e.target;
    const o = state.offer;
    if (!o) return;
    if (el.dataset.f) {
      o[el.dataset.f] = el.dataset.f === "validityDays" ? num(el.value) : el.value;
    } else if (el.dataset.sf) {
      o.sections[+el.dataset.s][el.dataset.sf] = el.value;
    } else if (el.dataset.if) {
      const it = o.sections[+el.dataset.s].items[+el.dataset.i];
      it[el.dataset.if] = ["quantity", "unitPrice"].includes(el.dataset.if) ? num(el.value) : el.value;
      refreshTotals();
    }
  });

  $("offerEditor").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const o = state.offer;
    if (b.dataset.addRow !== undefined) {
      o.sections[+b.dataset.addRow].items.push({ description: "", unit: "бр.", quantity: 1, unitPrice: 0 });
    } else if (b.dataset.delRow) {
      const [si, ii] = b.dataset.delRow.split("-").map(Number);
      o.sections[si].items.splice(ii, 1);
    } else if (b.dataset.delSection !== undefined) {
      if (!confirm("Да се изтрие ли целият раздел?")) return;
      o.sections.splice(+b.dataset.delSection, 1);
    } else if (b.dataset.addSection !== undefined) {
      o.sections.push({ name: "Нов раздел", items: [{ description: "", unit: "бр.", quantity: 1, unitPrice: 0 }] });
    } else return;
    renderOffer();
  });

  $("newBtn").addEventListener("click", () => {
    if (state.offer && !confirm("Да започнем ли нова оферта? Текущата ще бъде изчистена.")) return;
    state.file = null;
    state.contents = [];
    state.offer = null;
    $("fileInput").value = "";
    $("notes").value = "";
    $("fileName").hidden = true;
    $("analyzeBtn").disabled = true;
    $("messages").innerHTML = "";
    $("chatCard").hidden = true;
    $("offerCard").hidden = true;
    $("diagramCard").hidden = true;
    $("resultCard").hidden = true;
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  // ------------------------------------------------------------ Данни за документите

  function lines(s) {
    return String(s || "")
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  function conditions(o) {
    const c = [];
    if (o.deliveryTime) c.push(["Срок за изпълнение", o.deliveryTime]);
    if (o.paymentTerms) c.push(["Условия на плащане", o.paymentTerms]);
    if (o.warranty) c.push(["Гаранция", o.warranty]);
    if (o.validityDays) c.push(["Валидност на офертата", `${o.validityDays} дни от датата на издаване`]);
    return c;
  }

  function companyLines() {
    return [COMPANY.address, COMPANY.eik, [COMPANY.phone, COMPANY.email].filter(Boolean).join(" · ")].filter(Boolean);
  }

  const fmtQty = (n) => n.toLocaleString("bg-BG", { maximumFractionDigits: 3 });

  // ------------------------------------------------------------ Word (.docx)

  $("docxBtn").addEventListener("click", async () => {
    try {
      const blob = await buildDocx(state.offer);
      saveBlob(blob, fileBase() + ".docx");
    } catch (err) {
      console.error(err);
      toast("Грешка при създаване на Word файла: " + err.message);
    }
  });

  async function buildDocx(o) {
    const D = window.docx;
    if (!D) throw new Error("Библиотеката за Word не е заредена.");
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, BorderStyle, ShadingType, HeadingLevel } = D;
    const t = totals(o);
    const FONT = "Calibri";
    const txt = (text, opts = {}) => new TextRun({ text: String(text ?? ""), font: FONT, size: opts.size || 20, bold: opts.bold, color: opts.color, italics: opts.italics });
    const para = (text, opts = {}) =>
      new Paragraph({ children: [txt(text, opts)], alignment: opts.align, spacing: { after: opts.after ?? 80 }, heading: opts.heading });

    const widths = [7, 49, 9, 9, 13, 13];
    const cell = (text, opts = {}) =>
      new TableCell({
        width: { size: opts.width ?? 10, type: WidthType.PERCENTAGE },
        columnSpan: opts.span,
        shading: opts.fill ? { type: ShadingType.CLEAR, color: "auto", fill: opts.fill } : undefined,
        margins: { top: 40, bottom: 40, left: 80, right: 80 },
        children: [new Paragraph({ alignment: opts.align, children: [txt(text, { bold: opts.bold, size: 18, color: opts.color })] })],
      });

    const rows = [
      new TableRow({
        tableHeader: true,
        children: ["№", "Описание", "Мярка", "К-во", "Ед. цена", "Сума"].map((h, i) =>
          cell(h, { bold: true, fill: "1F3A64", color: "FFFFFF", width: widths[i], align: i >= 3 ? AlignmentType.RIGHT : undefined }),
        ),
      }),
    ];
    o.sections.forEach((s, si) => {
      rows.push(new TableRow({ children: [cell(s.name, { span: 6, bold: true, fill: "E8EEF7", width: 100 })] }));
      s.items.forEach((it, ii) => {
        rows.push(
          new TableRow({
            children: [
              cell(`${si + 1}.${ii + 1}`, { width: widths[0] }),
              cell(it.description, { width: widths[1] }),
              cell(it.unit, { width: widths[2] }),
              cell(fmtQty(it.quantity), { width: widths[3], align: AlignmentType.RIGHT }),
              cell(money(it.unitPrice), { width: widths[4], align: AlignmentType.RIGHT }),
              cell(money(round2(it.quantity * it.unitPrice)), { width: widths[5], align: AlignmentType.RIGHT }),
            ],
          }),
        );
      });
      rows.push(
        new TableRow({
          children: [
            cell(`Общо ${s.name}:`, { span: 5, align: AlignmentType.RIGHT, bold: true, width: 87 }),
            cell(money(t.sectionSums[si]), { align: AlignmentType.RIGHT, bold: true, width: 13 }),
          ],
        }),
      );
    });
    const totalRow = (label, val, bold) =>
      new TableRow({
        children: [
          cell(label, { span: 5, align: AlignmentType.RIGHT, bold, width: 87, fill: bold ? "FFF3C4" : undefined }),
          cell(money(val), { align: AlignmentType.RIGHT, bold, width: 13, fill: bold ? "FFF3C4" : undefined }),
        ],
      });
    rows.push(totalRow("Общо без ДДС:", t.net), totalRow(`ДДС ${Math.round(VAT * 100)}%:`, t.vat), totalRow("ОБЩО С ДДС:", t.gross, true));

    const border = { style: BorderStyle.SINGLE, size: 4, color: "C9D1DD" };
    const table = new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border },
      rows,
    });

    const children = [
      para(COMPANY.name || "", { bold: true, size: 28, color: "1F3A64", after: 20 }),
      ...companyLines().map((l) => para(l, { size: 18, color: "666666", after: 0 })),
      para("", { after: 200 }),
      para(`ОФЕРТА № ${o.number}`, { bold: true, size: 32, align: AlignmentType.CENTER, after: 40 }),
      para(`от ${o.date}`, { align: AlignmentType.CENTER, color: "666666", after: 240 }),
    ];
    if (o.clientName) children.push(new Paragraph({ children: [txt("До: ", { bold: true }), txt(o.clientName)], spacing: { after: 60 } }));
    if (o.projectName) children.push(new Paragraph({ children: [txt("Обект: ", { bold: true }), txt(o.projectName)], spacing: { after: 60 } }));
    children.push(new Paragraph({ children: [txt("Относно: ", { bold: true }), txt(o.title)], spacing: { after: 200 } }));
    children.push(para("Уважаеми господин/госпожо,", { after: 80 }));
    children.push(para(o.summary || "Във връзка с Вашето запитване Ви представяме нашето предложение:", { after: 200 }));
    children.push(table);

    const bulletBlock = (title, items) => {
      if (!items.length) return;
      children.push(para(title, { bold: true, size: 22, after: 60 }));
      items.forEach((x) => children.push(new Paragraph({ children: [txt("•  " + x)], spacing: { after: 40 }, indent: { left: 240 } })));
      children.push(para("", { after: 80 }));
    };
    children.push(para("", { after: 120 }));
    const cond = conditions(o);
    if (cond.length) {
      children.push(para("Търговски условия", { bold: true, size: 22, after: 60 }));
      cond.forEach(([k, v]) => children.push(new Paragraph({ children: [txt(k + ": ", { bold: true }), txt(v)], spacing: { after: 40 } })));
      children.push(para("", { after: 80 }));
    }
    bulletBlock("Допускания", lines(o.assumptions));
    bulletBlock("Не е включено в цената", lines(o.exclusions));
    children.push(para("Всички цени са в евро.", { italics: true, size: 18, color: "666666", after: 300 }));
    children.push(para("С уважение,", { after: 40 }));
    children.push(para(COMPANY.person || "", { bold: true, after: 0 }));
    children.push(para(COMPANY.name || "", { after: 0 }));

    const doc = new Document({
      creator: COMPANY.name || "Offers",
      title: `Оферта ${o.number}`,
      sections: [{ properties: { page: { margin: { top: 1000, bottom: 1000, left: 1000, right: 1000 } } }, children }],
    });
    return Packer.toBlob(doc);
  }

  // ------------------------------------------------------------ PDF

  $("pdfBtn").addEventListener("click", async () => {
    try {
      if (!window.pdfMake) throw new Error("Библиотеката за PDF не е заредена.");
      await window.pdfMake.createPdf(buildPdf(state.offer)).download(fileBase() + ".pdf");
    } catch (err) {
      console.error(err);
      toast("Грешка при създаване на PDF: " + err.message);
    }
  });

  function buildPdf(o) {
    const t = totals(o);
    const R = { alignment: "right" };
    const body = [
      ["№", "Описание", "Мярка", "К-во", "Ед. цена", "Сума"].map((h, i) => ({
        text: h,
        bold: true,
        color: "#ffffff",
        fillColor: "#1f3a64",
        alignment: i >= 3 ? "right" : "left",
      })),
    ];
    o.sections.forEach((s, si) => {
      body.push([{ text: s.name, colSpan: 6, bold: true, fillColor: "#e8eef7" }, {}, {}, {}, {}, {}]);
      s.items.forEach((it, ii) => {
        body.push([
          `${si + 1}.${ii + 1}`,
          it.description,
          it.unit,
          { text: fmtQty(it.quantity), ...R },
          { text: money(it.unitPrice), ...R, noWrap: true },
          { text: money(round2(it.quantity * it.unitPrice)), ...R, noWrap: true },
        ]);
      });
      body.push([{ text: `Общо ${s.name}:`, colSpan: 5, bold: true, ...R }, {}, {}, {}, {}, { text: money(t.sectionSums[si]), bold: true, ...R, noWrap: true }]);
    });
    const tot = (label, v, grand) => [
      { text: label, colSpan: 5, bold: grand, ...R, fillColor: grand ? "#fff3c4" : undefined },
      {}, {}, {}, {},
      { text: money(v), bold: grand, ...R, noWrap: true, fillColor: grand ? "#fff3c4" : undefined },
    ];
    body.push(tot("Общо без ДДС:", t.net), tot(`ДДС ${Math.round(VAT * 100)}%:`, t.vat), tot("ОБЩО С ДДС:", t.gross, true));

    const content = [
      { text: COMPANY.name || "", style: "company" },
      ...companyLines().map((l) => ({ text: l, style: "muted" })),
      { text: `ОФЕРТА № ${o.number}`, style: "title" },
      { text: `от ${o.date}`, alignment: "center", style: "muted", margin: [0, 0, 0, 16] },
    ];
    if (o.clientName) content.push({ text: [{ text: "До: ", bold: true }, o.clientName], margin: [0, 0, 0, 3] });
    if (o.projectName) content.push({ text: [{ text: "Обект: ", bold: true }, o.projectName], margin: [0, 0, 0, 3] });
    content.push({ text: [{ text: "Относно: ", bold: true }, o.title], margin: [0, 0, 0, 12] });
    content.push({ text: "Уважаеми господин/госпожо,", margin: [0, 0, 0, 4] });
    content.push({ text: o.summary || "Във връзка с Вашето запитване Ви представяме нашето предложение:", margin: [0, 0, 0, 12] });
    content.push({
      table: { headerRows: 1, widths: [26, "*", 38, 38, 68, 72], body },
      layout: {
        hLineColor: () => "#c9d1dd",
        vLineColor: () => "#c9d1dd",
        hLineWidth: () => 0.5,
        vLineWidth: () => 0.5,
        paddingTop: () => 3,
        paddingBottom: () => 3,
      },
      fontSize: 9,
      margin: [0, 0, 0, 16],
    });

    const cond = conditions(o);
    if (cond.length) {
      content.push({ text: "Търговски условия", style: "h2" });
      cond.forEach(([k, v]) => content.push({ text: [{ text: k + ": ", bold: true }, v], margin: [0, 0, 0, 2] }));
    }
    const a = lines(o.assumptions);
    if (a.length) content.push({ text: "Допускания", style: "h2" }, { ul: a });
    const ex = lines(o.exclusions);
    if (ex.length) content.push({ text: "Не е включено в цената", style: "h2" }, { ul: ex });
    content.push({ text: "Всички цени са в евро.", style: "muted", italics: true, margin: [0, 12, 0, 20] });
    content.push({ text: "С уважение,", margin: [0, 0, 0, 2] }, { text: COMPANY.person || "", bold: true }, { text: COMPANY.name || "" });

    return {
      pageSize: "A4",
      pageMargins: [40, 40, 40, 50],
      info: { title: `Оферта ${o.number}`, author: COMPANY.name || "" },
      defaultStyle: { font: "Roboto", fontSize: 10, lineHeight: 1.15 },
      styles: {
        company: { fontSize: 15, bold: true, color: "#1f3a64" },
        muted: { fontSize: 9, color: "#666666" },
        title: { fontSize: 17, bold: true, alignment: "center", margin: [0, 20, 0, 2] },
        h2: { fontSize: 11, bold: true, margin: [0, 10, 0, 4] },
      },
      footer: (page, pages) => ({ text: `стр. ${page} от ${pages}`, alignment: "center", fontSize: 8, color: "#999999" }),
      content,
    };
  }

  // ------------------------------------------------------------ Старт

  if (COMPANY.name) {
    $("brandName").textContent = `${COMPANY.name} · Оферти`;
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem("offers_token") || "null");
    if (saved && saved.exp > Date.now() / 1000 + 60) {
      state.token = saved.token;
      showApp();
    }
  } catch {}

  // За тестове/отстраняване на грешки
  window.__offers = { state, setOffer, buildPdf, buildDocx, api, lintOffer };
})();
