/* Еднолинейна схема → спецификации, клеми, проводници, табелки, разположение, КСС.
 *
 * Чист JavaScript без зависимости: работи в браузъра (window.DiagramCore) и в Node (за тестове).
 * AI само извлича апаратите от чертежа; всичко тук е детерминирано и проверимо.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DiagramCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ------------------------------------------------------------ Константи и правила

  const POLES = { "1P": 1, "1P+N": 2, "2P": 2, "3P": 3, "3P+N": 4, "4P": 4 };
  const MODULE_MM = 18;
  const STD_CURRENTS = [1, 2, 3, 4, 6, 10, 13, 16, 20, 25, 32, 40, 50, 63, 80, 100, 125, 160, 200, 250];
  const TERMINAL_SIZES = [2.5, 4, 6, 10, 16, 35, 50, 70, 95];
  // Ширина на редова клема (мм) по сечение – типични стойности за винтови клеми.
  const TERMINAL_WIDTH = { 2.5: 5.2, 4: 6.2, 6: 8.2, 10: 10.2, 16: 12.2, 35: 16, 50: 20, 70: 22, 95: 25 };
  // Сечение на вътрешните проводници (ПВ-А2 / H07V-K) по номиналния ток на защитата пред тях.
  const WIRE_BY_CURRENT = [
    [10, 1.5], [16, 2.5], [25, 4], [32, 6], [50, 10], [63, 16], [80, 25], [100, 35], [125, 50], [160, 70], [250, 120],
  ];
  // Приблизителна допустима токова натовареност на кабел (А) за проверка автомат/кабел.
  const CABLE_AMPACITY = { 1.5: 16, 2.5: 21, 4: 28, 6: 36, 10: 50, 16: 66, 25: 84, 35: 104, 50: 125, 70: 160, 95: 194 };
  const SPD_WIRE_MM2 = 6; // свързване на катоден отводител (тип 2)
  const COLORS = { L1: "кафяв", L2: "черен", L3: "сив", L: "кафяв", N: "син", PE: "жълто-зелен" };
  const COLOR_HEX = { L1: "#8b4513", L2: "#111111", L3: "#808080", L: "#8b4513", N: "#1e6fd9", PE: "#3a9a2a" };
  const RESERVE = 0.2; // 20% резерв на модули
  const ROW_PITCH = 150; // мм: ред апарати (90 мм) + кабелен канал
  const DUCT = 40; // мм ширина на вертикалния кабелен канал

  const ENCLOSURES_WALL = [];
  for (const W of [400, 500, 600, 800, 1000]) for (const H of [500, 600, 700, 800, 1000, 1200, 1400]) ENCLOSURES_WALL.push({ W, H, D: W >= 800 ? 300 : 250 });

  const round1 = (n) => Math.round(n * 10) / 10;
  const round2 = (n) => Math.round(n * 100) / 100;
  const sum = (a) => a.reduce((x, y) => x + (Number(y) || 0), 0);

  function polesOf(d) {
    return POLES[d.poles] || 1;
  }
  function stdCurrent(a) {
    return STD_CURRENTS.find((c) => c >= a) || a;
  }
  function wireFor(In) {
    for (const [lim, s] of WIRE_BY_CURRENT) if (In <= lim) return s;
    return 150;
  }
  function terminalFor(mm2) {
    return TERMINAL_SIZES.find((t) => t >= mm2) || mm2;
  }
  function fmtMm2(x) {
    return String(x).replace(".", ",");
  }

  // ------------------------------------------------------------ Нормализиране на AI данните

  function normalize(ex) {
    const panels = (ex?.panels || []).map((p, pi) => {
      const devices = (p.devices || []).map((d, i) => ({
        ref: String(d.ref || `D${i + 1}`).trim(),
        parent: String(d.parent || "").trim(),
        kind: d.kind || "mcb",
        model: String(d.model || "").trim(),
        poles: POLES[d.poles] ? d.poles : "1P",
        curve: String(d.curve || "").trim().toUpperCase(),
        ratedA: Number(d.ratedA) || 0,
        sensitivityMa: Number(d.sensitivityMa) || 0,
        rcdType: normRcdType(d.rcdType),
        extra: String(d.extra || "").trim(),
        field: String(d.field || "").trim(),
        busLabel: String(d.busLabel || "").trim(),
        circuit: d.circuit && String(d.circuit.id || "").trim() ? {
          id: String(d.circuit.id).trim(),
          consumer: String(d.circuit.consumer || "").trim(),
          phase: String(d.circuit.phase || "").replace(/\s/g, "").toUpperCase(),
          cable: String(d.circuit.cable || "").trim(),
          lamps: Number(d.circuit.lamps) || 0,
          sockets: Number(d.circuit.sockets) || 0,
          powerKW: Number(d.circuit.powerKW) || 0,
        } : null,
        confidence: d.confidence || "high",
        note: String(d.note || "").trim(),
      }));
      return {
        id: String(p.id || `Табло ${pi + 1}`).trim(),
        name: String(p.name || "").trim(),
        mounting: String(p.mounting || "").trim(),
        incomingCable: String(p.incomingCable || "").trim(),
        incomingSource: String(p.incomingSource || "").trim(),
        totals: p.totals || null,
        fieldTotals: Array.isArray(p.fieldTotals) ? p.fieldTotals : [],
        devices,
      };
    });
    return { drawing: ex?.drawing || {}, panels, issues: ex?.issues || [] };
  }

  function normRcdType(t) {
    const s = String(t || "").trim().toUpperCase().replace(/\s/g, "");
    if (!s) return "";
    if (s === "SI" || s === "A-SI" || s === "ASI" || s === "A SI") return "A-SI";
    return s;
  }

  // ------------------------------------------------------------ Дърво и помощни

  function tree(panel) {
    const byRef = new Map(panel.devices.map((d) => [d.ref, d]));
    const children = new Map();
    for (const d of panel.devices) {
      const p = byRef.has(d.parent) ? d.parent : "";
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(d);
    }
    return { byRef, children, kids: (ref) => children.get(ref) || [] };
  }

  function circuits(panel) {
    return panel.devices.filter((d) => d.circuit);
  }

  // Фази на апарата: от извода, от изводите под него (за ДТЗ) или от етикета на шината ("L2,N2,PE").
  function phasesOf(d, panel) {
    const n = polesOf(d);
    if (n >= 3) return ["L1", "L2", "L3"];
    const ph = (d.circuit?.phase || "").match(/L[123]/g);
    if (ph && ph.length) return ph;
    if (panel) {
      const kids = panel.devices.filter((k) => k.parent === d.ref);
      const set = [...new Set(kids.flatMap((k) => (k.circuit?.phase || "").match(/L[123]/g) || []))];
      if (set.length) return set;
    }
    const bl = (d.busLabel || "").match(/L[123]/g);
    if (bl && bl.length === 1) return bl;
    return ["L1"];
  }

  // "СВТ 3x4 mm2", "СВТ 3х1,5", "3x35+16+16", "NYM-J 5x2.5"
  function parseCable(s) {
    if (!s) return null;
    const t = String(s).replace(/х/gi, "x").replace(/,/g, ".");
    const m = t.match(/(\d+)\s*x\s*(\d+(?:\.\d+)?)((?:\s*\+\s*\d+(?:\.\d+)?)*)/i);
    if (!m) return null;
    const cores = +m[1];
    const size = +m[2];
    const extra = (m[3].match(/\d+(?:\.\d+)?/g) || []).map(Number);
    return { cores: cores + extra.length, phaseCores: cores, size, extra, type: t.replace(m[0], "").replace(/mm2|мм2/gi, "").trim() };
  }

  // Проводници на извод според кабела и полюсите
  function circuitConductors(d) {
    const c = parseCable(d.circuit?.cable);
    const n = polesOf(d);
    const phs = phasesOf(d);
    const size = c ? c.size : 2.5;
    let list;
    if (n >= 3 || phs.length >= 3) {
      list = ["L1", "L2", "L3"];
      if (!c || c.cores >= 5) list.push("N");
      list.push("PE");
    } else {
      list = [phs[0] || "L1", "N"];
      if (!c || c.cores >= 3) list.push("PE");
    }
    return { size, assumed: !c, list };
  }

  // ------------------------------------------------------------ Проверки

  function checks(panel) {
    const out = [];
    const t = tree(panel);
    const cs = circuits(panel);
    const add = (level, text) => out.push({ level, text });

    // Суми спрямо "ОБЩО" от чертежа
    const groups = [{ label: `табло ${panel.id}`, totals: panel.totals, list: cs }];
    for (const ft of panel.fieldTotals || []) {
      const lbl = String(ft.label || "");
      const list = cs.filter((d) => lbl && sameField(d.field, lbl));
      if (list.length) groups.push({ label: `поле „${lbl}“`, totals: ft, list });
    }
    for (const g of groups) {
      if (!g.totals) continue;
      const calc = {
        lamps: sum(g.list.map((d) => d.circuit.lamps)),
        sockets: sum(g.list.map((d) => d.circuit.sockets)),
        installedKW: round1(sum(g.list.map((d) => d.circuit.powerKW))),
      };
      const names = { lamps: "лампени излази", sockets: "контактни излази", installedKW: "инсталирана мощност (kW)" };
      for (const k of Object.keys(calc)) {
        const drawn = Number(g.totals[k]);
        if (!drawn) continue;
        const ok = k === "installedKW" ? Math.abs(drawn - calc[k]) <= Math.max(0.6, drawn * 0.02) : drawn === calc[k];
        if (!ok) add("warn", `${g.label}: ${names[k]} по редовете = ${fmt(calc[k])}, а в „ОБЩО“ на чертежа = ${fmt(drawn)}.`);
      }
    }

    // Баланс по фази
    const ph = { L1: 0, L2: 0, L3: 0 };
    for (const d of cs) {
      const p = phasesOf(d);
      for (const x of p) ph[x] += d.circuit.powerKW / p.length;
    }
    const vals = Object.values(ph);
    const max = Math.max(...vals);
    const min = Math.min(...vals);
    if (max > 0 && (max - min) / max > 0.25) {
      add("info", `Неравномерно натоварване по фази: L1 = ${round1(ph.L1)} kW, L2 = ${round1(ph.L2)} kW, L3 = ${round1(ph.L3)} kW.`);
    }

    for (const d of panel.devices) {
      if (d.confidence === "low") add("warn", `${d.ref}${d.circuit ? " (" + d.circuit.id + ")" : ""}: AI не е сигурен в разчитането${d.note ? " – " + d.note : ""}. Проверете на чертежа.`);
      if (d.parent && !t.byRef.has(d.parent)) add("warn", `${d.ref}: захранва се от „${d.parent}“, който липсва в списъка.`);
      if (["mcb", "rcbo", "mccb"].includes(d.kind) && d.ratedA && !STD_CURRENTS.includes(d.ratedA)) {
        add("warn", `${d.ref}: ${d.ratedA} A не е стандартен номинален ток за съвременните серии. В КСС е заложен ${stdCurrent(d.ratedA)} A – проверете селективността.`);
      }
      if (d.circuit && ["mcb", "rcbo", "mccb"].includes(d.kind)) {
        const c = parseCable(d.circuit.cable);
        if (!c && d.circuit.consumer.toLowerCase() !== "резерва") add("info", `${d.circuit.id}: кабелът не е разчетен – клемите са оразмерени за ${polesOf(d) >= 3 ? "5" : "3"}x2,5 мм².`);
        if (c && CABLE_AMPACITY[c.size] && d.ratedA > CABLE_AMPACITY[c.size]) {
          add("warn", `${d.circuit.id}: автомат ${d.ratedA} A е голям за кабел ${fmtMm2(c.size)} мм² (≈${CABLE_AMPACITY[c.size]} A).`);
        }
      }
      if (d.kind === "rcd") {
        const kids = t.kids(d.ref);
        const sumIn = sum(kids.map((k) => k.ratedA));
        if (kids.length && d.ratedA && sumIn > d.ratedA * 2.5) {
          add("info", `${d.ref}: сумата на автоматите под ДТЗ е ${sumIn} A при ДТЗ ${d.ratedA} A – проверете дали ДТЗ не е малка.`);
        }
      }
    }
    // Различни N за ДТЗ с един и същ етикет
    const busCount = {};
    for (const d of panel.devices) if (d.kind === "rcd" && d.busLabel) busCount[d.busLabel] = (busCount[d.busLabel] || 0) + 1;
    const dup = Object.entries(busCount).filter(([, n]) => n > 1).map(([k]) => k);
    if (dup.length) add("info", `Етикетите на шини ${dup.join("; ")} се повтарят за няколко ДТЗ. Всяка ДТЗ трябва да има собствена N клема – така е заложено в клемите и проводниците.`);
    return out;
  }

  function sameField(a, b) {
    const n = (s) => String(s || "").toLowerCase().replace(/[^a-zа-я0-9]/g, "");
    const x = n(a);
    const y = n(b);
    if (!x || !y) return false;
    return x.includes(y) || y.includes(x) || commonWord(a, b);
  }
  function commonWord(a, b) {
    const w = (s) => String(s).toLowerCase().split(/[^a-zа-я0-9]+/).filter((x) => x.length > 4 && !["общо", "шина", "поле"].includes(x));
    const A = new Set(w(a));
    return w(b).some((x) => A.has(x));
  }
  function fmt(n) {
    return String(n).replace(".", ",");
  }

  // ------------------------------------------------------------ Описания на апарати

  const KIND_NAME = {
    mcb: "Автоматичен прекъсвач",
    rcbo: "Автоматичен прекъсвач с ДТЗ",
    rcd: "Дефектнотокова защита (ДТЗ)",
    mccb: "Мощностен автоматичен прекъсвач (лят корпус)",
    switch: "Товаров прекъсвач",
    spd: "Катоден отводител (защита от пренапрежения)",
    fuse: "Предпазител",
    contactor: "Контактор",
    other: "Апарат",
  };

  function describe(d) {
    const parts = [KIND_NAME[d.kind] || "Апарат"];
    if (d.model) parts.push(d.model);
    const spec = [d.poles];
    if (d.curve && ["mcb", "rcbo"].includes(d.kind)) spec.push(`крива ${d.curve}`);
    if (d.ratedA) spec.push(`${d.ratedA} A`);
    if (d.sensitivityMa) spec.push(`${d.sensitivityMa} mA`);
    if (d.rcdType) spec.push(`тип ${d.rcdType}`);
    if (d.extra) spec.push(d.extra);
    return parts.join(" ") + ", " + spec.join(", ");
  }

  function deviceKey(d) {
    return [d.kind, d.model, d.poles, d.curve, d.ratedA, d.sensitivityMa, d.rcdType, d.extra].join("|");
  }

  function moduleWidth(d) {
    if (d.kind === "mccb") return 0; // монтира се на плочата, не на DIN шина
    return polesOf(d);
  }

  // ------------------------------------------------------------ Клеми

  function terminals(panel) {
    const t = tree(panel);
    const list = []; // {strip, no, size, conductor, circuit, device, field, kind:'L'|'N'|'PE', bridgeGroup}
    // Вход -X0
    const inc = parseCable(panel.incomingCable);
    if (inc) {
      const sizes = [inc.size, inc.size, inc.size, inc.extra[0] || inc.size, inc.extra[1] || inc.extra[0] || inc.size];
      ["L1", "L2", "L3", "N", "PE"].forEach((c, i) => {
        if (i === 3 && inc.cores < 4) return;
        list.push({ strip: "X0", size: terminalFor(sizes[i]), wire: sizes[i], conductor: c, kind: c.startsWith("L") ? "L" : c, circuit: "Вход", device: "", field: "Вход", type: c === "PE" ? "PE" : "N/L" });
      });
    }
    // Изводи -X1: групирани по ДТЗ – L клеми, после N клеми (с мостче), после PE клеми.
    const cs = circuits(panel);
    const groups = [];
    const seen = new Set();
    for (const d of cs) {
      if (seen.has(d.ref)) continue;
      const parent = t.byRef.get(d.parent);
      if (parent && parent.kind === "rcd") {
        const sib = cs.filter((x) => x.parent === parent.ref);
        sib.forEach((x) => seen.add(x.ref));
        groups.push({ rcd: parent, list: sib, field: d.field });
      } else {
        seen.add(d.ref);
        groups.push({ rcd: null, list: [d], field: d.field });
      }
    }
    let bridge = 0;
    const bridges = [];
    for (const g of groups) {
      const cond = g.list.map((d) => ({ d, c: circuitConductors(d) }));
      const lTerms = [];
      const nTerms = [];
      const peTerms = [];
      for (const { d, c } of cond) {
        const sz = terminalFor(c.size);
        for (const x of c.list) {
          const item = { strip: "X1", size: sz, wire: c.size, conductor: x, kind: x.startsWith("L") ? "L" : x, circuit: d.circuit.id, device: d.ref, field: d.field, type: x === "PE" ? "PE" : "N/L", assumed: c.assumed };
          if (x === "N") nTerms.push(item);
          else if (x === "PE") peTerms.push(item);
          else lTerms.push(item);
        }
      }
      if (g.rcd && nTerms.length > 1) {
        bridge++;
        nTerms.forEach((x) => (x.bridgeGroup = bridge));
        bridges.push({ id: bridge, poles: nTerms.length, size: nTerms[0].size, rcd: g.rcd.ref });
      }
      list.push(...lTerms, ...nTerms, ...peTerms);
    }
    // Номерация по ленти
    const counters = {};
    for (const x of list) {
      counters[x.strip] = (counters[x.strip] || 0) + 1;
      x.no = counters[x.strip];
      x.tag = `${x.strip}:${x.no}`;
    }
    // Крайни капачки: при смяна на сечението (серията) и в края на лентата.
    const endCovers = {};
    const fieldChanges = [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const b = list[i + 1];
      if (!b || b.strip !== a.strip || b.size !== a.size) endCovers[a.size] = (endCovers[a.size] || 0) + 1;
      if (b && b.strip === a.strip && b.field !== a.field) fieldChanges.push(a.tag);
    }
    return { list, bridges, endCovers, fieldChanges };
  }

  // ------------------------------------------------------------ Разположение

  // Брой апарати и модули, групи, които не се разделят между редовете
  function dinGroups(panel) {
    const t = tree(panel);
    const groups = [];
    const placed = new Set();
    for (const d of panel.devices) {
      if (placed.has(d.ref) || moduleWidth(d) === 0) continue;
      let members = [d];
      if (d.kind === "rcd") members = [d, ...t.kids(d.ref).filter((k) => moduleWidth(k) > 0)];
      if (d.kind === "mcb" && !d.circuit) members = [d, ...t.kids(d.ref).filter((k) => k.kind === "spd")]; // автомат + катоден отводител
      members = members.filter((m) => !placed.has(m.ref));
      members.forEach((m) => placed.add(m.ref));
      groups.push({ members, modules: sum(members.map(moduleWidth)), field: d.field || (d.kind === "mcb" && !d.circuit ? "SPD" : "") });
    }
    return groups;
  }

  function layout(panel) {
    const groups = dinGroups(panel);
    const modules = sum(groups.map((g) => g.modules));
    const mccbs = panel.devices.filter((d) => d.kind === "mccb");
    const terms = terminals(panel);
    const termLen = sum(terms.list.map((x) => TERMINAL_WIDTH[x.size] || 8)) + 10 * (Object.values(terms.endCovers).reduce((a, b) => a + b, 0) + terms.fieldChanges.length + 4);
    const flush = /вград|скрит/i.test(panel.mounting);

    const fit = (W) => {
      const usable = W - 2 * DUCT - 60;
      const cap = Math.floor(usable / MODULE_MM);
      const rows = packRows(groups, cap, Math.ceil(modules * (1 + RESERVE)));
      const termRows = Math.max(1, Math.ceil(termLen / usable));
      const mccbZone = mccbs.length ? 260 : 0;
      const H = 60 + mccbZone + rows.length * ROW_PITCH + termRows * ROW_PITCH + 100;
      return { W, usable, cap, rows, termRows, mccbZone, Hneed: H };
    };

    let best = null;
    if (flush && !mccbs.length) {
      // Табло за вграждане: 24 модула на ред (432 мм)
      const cap = 24;
      const rows = packRows(groups, cap, Math.ceil(modules * (1 + RESERVE)));
      const termRows = Math.max(1, Math.ceil(termLen / (cap * MODULE_MM)));
      const n = rows.length + termRows;
      best = {
        type: "flush",
        W: 600, H: 150 + n * 150, D: 110,
        usable: cap * MODULE_MM, cap, rows, termRows, mccbZone: 0,
        enclosure: `Табло за вграждане, ${n} реда × 24 модула (${n * 24} модула), с прозрачна врата, IP40`,
        note: n > 6 ? "Нужни са повече от 6 реда – обичайно това са 2 табла за вграждане едно до друго или стенен шкаф." : "",
      };
    } else {
      for (const W of [400, 500, 600, 800, 1000]) {
        const f = fit(W);
        const enc = ENCLOSURES_WALL.find((e) => e.W === W && e.H >= f.Hneed);
        if (!enc) continue;
        const area = enc.W * enc.H;
        if (!best || area < best.area - 1 || (Math.abs(area - best.area) < 1 && enc.H < best.H)) {
          best = { type: "wall", area, ...f, H: enc.H, D: mccbs.length ? Math.max(enc.D, 300) : enc.D, enclosure: "" };
        }
      }
      if (!best) {
        const f = fit(1000);
        best = { type: "wall", ...f, H: Math.ceil(f.Hneed / 100) * 100, D: 400, enclosure: "" };
      }
      best.enclosure = `Метален шкаф за стенен монтаж с монтажна плоча, ${best.H}×${best.W}×${best.D} мм (В×Ш×Д), IP54${flush ? " (на схемата е указан вграден монтаж – при мощностен прекъсвач е нужен шкаф)" : ""}`;
    }

    // Координати (мм) – отгоре надолу: мощностни прекъсвачи, редове апарати, клеми
    const x0 = best.type === "flush" ? 84 : DUCT + 30;
    let y = best.type === "flush" ? 90 : 80;
    const pos = new Map();
    if (mccbs.length) {
      mccbs.forEach((m, i) => pos.set(m.ref, { x: x0 + i * 130, y, w: 105, h: 161, row: -1 }));
      y += best.mccbZone;
    }
    best.rows.forEach((row, ri) => {
      let x = x0;
      for (const d of row.devices) {
        const w = moduleWidth(d) * MODULE_MM;
        pos.set(d.ref, { x, y, w, h: 90, row: ri });
        x += w;
      }
      row.y = y;
      row.used = row.modules;
      y += ROW_PITCH;
    });
    // Клеми: по реда на лентата, пренасяне на нов ред
    const tpos = new Map();
    let tx = x0;
    let trow = 0;
    const termY0 = y;
    for (const x of terms.list) {
      const w = TERMINAL_WIDTH[x.size] || 8;
      if (tx + w > x0 + best.usable) {
        trow++;
        tx = x0;
      }
      tpos.set(x.tag, { x: tx, y: termY0 + trow * ROW_PITCH, w, h: 50 });
      tx += w;
    }
    best.termRows = Math.max(best.termRows, trow + 1);
    best.termY0 = termY0;
    best.x0 = x0;
    best.pos = pos;
    best.tpos = tpos;
    best.modules = modules;
    best.capacity = best.rows.length * best.cap;
    best.terms = terms;
    best.nBar = { x: best.W - DUCT - 20 - 120, y: 30, w: 120, h: 15 };
    best.peBar = { x: x0, y: best.H - 70, w: 160, h: 15 };
    return best;
  }

  function packRows(groups, cap, minModules) {
    const rows = [];
    let cur = { devices: [], modules: 0 };
    let lastField = null;
    for (const g of groups) {
      // ново поле започва на нов ред, ако има място за още един ред; иначе продължава
      const fieldBreak = lastField !== null && g.field && lastField && g.field !== lastField && g.field !== "SPD";
      lastField = g.field || lastField;
      if ((cur.modules + g.modules > cap || fieldBreak) && cur.devices.length) {
        rows.push(cur);
        cur = { devices: [], modules: 0 };
      }
      if (g.modules > cap) {
        // голяма група – разделя се
        for (const m of g.members) {
          if (cur.modules + moduleWidth(m) > cap) {
            rows.push(cur);
            cur = { devices: [], modules: 0 };
          }
          cur.devices.push(m);
          cur.modules += moduleWidth(m);
        }
        continue;
      }
      cur.devices.push(...g.members);
      cur.modules += g.modules;
    }
    if (cur.devices.length) rows.push(cur);
    // резерв: добавя празни редове, ако свободните модули са под 20%
    while (rows.length * cap < minModules) rows.push({ devices: [], modules: 0 });
    return rows;
  }

  // ------------------------------------------------------------ Проводници (вътрешно окабеляване)

  function wires(panel, lay) {
    lay = lay || layout(panel);
    const t = tree(panel);
    const terms = lay.terms;
    const out = [];
    const center = (p) => (p ? { x: p.x + p.w / 2, y: p.y + p.h / 2 } : { x: 0, y: 0 });
    const P = (ref) => center(lay.pos.get(ref));
    const T = (tag) => center(lay.tpos.get(tag));
    const NBAR = center(lay.nBar);
    const PEBAR = center(lay.peBar);
    const DIST = { x: lay.x0 + 60, y: 40 };
    const len = (a, b) => Math.max(0.3, round2((Math.abs(a.x - b.x) + Math.abs(a.y - b.y)) / 1000 * 1.2 + 0.15));
    const add = (from, to, a, b, conductor, size, note) => out.push({ from, to, conductor, color: COLORS[conductor] || "", size, length: len(a, b), note: note || "" });

    const roots = t.kids("");
    const xInc = terms.list.filter((x) => x.strip === "X0");
    const xTag = (c) => xInc.find((x) => x.conductor === c);
    const inc = parseCable(panel.incomingCable);
    const incSize = inc ? inc.size : 16;
    const nSize = inc ? inc.extra[0] || inc.size : 16;
    const multiRoot = roots.length > 1;

    // Вход → разпределителен блок (при няколко апарата на входа) или към главния апарат
    if (multiRoot) {
      for (const c of ["L1", "L2", "L3"]) if (xTag(c)) add(xTag(c).tag, "W0:" + c, T(xTag(c).tag), DIST, c, incSize, "вход → разпределителен блок");
    }
    if (xTag("N")) add(xTag("N").tag, "N-шина", T(xTag("N").tag), NBAR, "N", nSize, "вход → N шина");
    if (xTag("PE")) add(xTag("PE").tag, "PE-шина", T(xTag("PE").tag), PEBAR, "PE", inc ? inc.extra[1] || nSize : 16, "вход → PE шина");

    const feedPhases = (d) => {
      const n = polesOf(d);
      if (n >= 3) return ["L1", "L2", "L3"];
      return [phasesOf(d, panel)[0] || "L1"];
    };

    const walk = (d, upstreamIn, srcName, srcPos) => {
      const phs = feedPhases(d);
      // захранване на апарата
      if (d.kind === "spd") {
        for (const c of ["L1", "L2", "L3"].slice(0, Math.min(3, polesOf(d)))) add(srcName(c), d.ref + ":" + c, srcPos, P(d.ref), c, SPD_WIRE_MM2, "катоден отводител");
        if (polesOf(d) >= 4 || d.poles === "1P+N") add("N-шина", d.ref + ":N", NBAR, P(d.ref), "N", SPD_WIRE_MM2, "катоден отводител");
        add(d.ref + ":PE", "PE-шина", P(d.ref), PEBAR, "PE", SPD_WIRE_MM2, "катоден отводител → PE");
        return;
      }
      const sz = wireFor(Math.min(upstreamIn || d.ratedA, d.ratedA || upstreamIn));
      const parent = t.byRef.get(d.parent);
      const viaComb = parent && parent.kind === "rcd" && d.kind === "mcb" && t.kids(parent.ref).filter((k) => k.kind === "mcb").length > 1 && t.kids(parent.ref)[0] !== d;
      if (!viaComb) {
        for (const c of phs) add(srcName(c), d.ref + ":" + c + "вх", srcPos, P(d.ref), c, sz, parent && parent.kind === "rcd" ? "ДТЗ → автомат" : "");
      }
      // нула към ДТЗ / многополюсни апарати без родител ДТЗ
      if (d.kind === "rcd" || d.kind === "rcbo" || ((d.poles === "3P+N" || d.poles === "4P" || d.poles === "1P+N") && d.kind !== "spd")) {
        const nSrc = parent && parent.kind === "rcd" ? parent.ref + ":N изх" : "N-шина";
        add(nSrc, d.ref + ":N вх", parent && parent.kind === "rcd" ? P(parent.ref) : NBAR, P(d.ref), "N", wireFor(d.ratedA), "");
      }
      // изводи
      if (d.circuit) {
        const own = terms.list.filter((x) => x.device === d.ref);
        const outSz = wireFor(d.ratedA);
        for (const x of own) {
          if (x.conductor === "PE") continue; // PE клемите са заземени през DIN шината
          if (x.conductor === "N") {
            if (parent && parent.kind === "rcd") {
              // N от ДТЗ – само към първата N клема от групата, останалите са с мостче
              const first = terms.list.find((y) => y.bridgeGroup && y.bridgeGroup === x.bridgeGroup);
              if (x.bridgeGroup && first && first.tag !== x.tag) continue;
              add(parent.ref + ":N изх", x.tag, P(parent.ref), T(x.tag), "N", outSz, x.bridgeGroup ? "N на групата, следващите N клеми – с мостче" : "");
            } else {
              add("N-шина", x.tag, NBAR, T(x.tag), "N", outSz, "");
            }
            continue;
          }
          add(d.ref + ":" + x.conductor + " изх", x.tag, P(d.ref), T(x.tag), x.conductor, outSz, "");
        }
      }
      // деца
      const kids = t.kids(d.ref);
      for (const k of kids) {
        walk(k, d.ratedA || upstreamIn, (c) => d.ref + ":" + c + " изх", P(d.ref));
      }
    };

    for (const r of roots) {
      const src = multiRoot ? (c) => "W0:" + c : (c) => (xTag(c) ? xTag(c).tag : "вход");
      walk(r, inc ? 999 : 0, src, multiRoot ? DIST : T((xTag("L1") || {}).tag));
    }
    // PE шина → DIN шини с PE клеми, врата
    const rails = lay.termRows;
    for (let i = 0; i < rails; i++) add("PE-шина", `DIN шина клеми ${i + 1}`, PEBAR, { x: lay.x0, y: lay.termY0 + i * ROW_PITCH }, "PE", 6, "заземяване на DIN шината с PE клеми");
    add("PE-шина", "врата", PEBAR, { x: lay.W, y: lay.H / 2 }, "PE", 6, "заземяване на вратата");

    out.forEach((w, i) => (w.no = i + 1));
    return out;
  }

  // ------------------------------------------------------------ Табелки

  function labels(panel) {
    const t = tree(panel);
    const out = [{ device: "", text: `${panel.id}${panel.name ? " – " + panel.name : ""}`, kind: "табло", size: "табела 100×30 мм, гравирана" }];
    for (const d of panel.devices) {
      if (d.circuit) {
        const c = d.circuit;
        const detail = [c.consumer, c.lamps ? `${c.lamps} лампи` : "", c.sockets ? `${c.sockets} контакта` : "", c.powerKW ? `${fmt(c.powerKW)} kW` : ""].filter(Boolean).join(", ");
        out.push({ device: d.ref, text: `${c.id} | ${detail} | ${c.phase || phasesOf(d).join(",")} | ${d.curve}${d.ratedA}A`, short: `${c.id} ${c.consumer}`.slice(0, 28), kind: "извод", size: `${moduleWidth(d) * MODULE_MM}×9 мм` });
      } else if (d.kind === "rcd") {
        const ks = t.kids(d.ref).map((k) => k.circuit?.id || k.ref).join(", ");
        out.push({ device: d.ref, text: `ДТЗ ${d.ratedA}A/${d.sensitivityMa}mA → ${ks}`, short: `ДТЗ → ${ks}`.slice(0, 28), kind: "ДТЗ", size: `${moduleWidth(d) * MODULE_MM}×9 мм` });
      } else if (d.kind === "spd") {
        out.push({ device: d.ref, text: "Катоден отводител", short: "Катоден отводител", kind: "SPD", size: `${moduleWidth(d) * MODULE_MM}×9 мм` });
      } else {
        const ks = t.kids(d.ref);
        const what = d.field || (ks.some((k) => k.kind === "spd") ? "Защита на катоден отводител" : "Главен");
        out.push({ device: d.ref, text: `${what} – ${d.curve ? d.curve : ""}${d.ratedA}A`, short: what.slice(0, 28), kind: "главен", size: d.kind === "mccb" ? "табела 60×20 мм" : `${moduleWidth(d) * MODULE_MM}×9 мм` });
      }
    }
    return out;
  }

  // ------------------------------------------------------------ Спецификация (количествена сметка)

  function bom(panel, lay) {
    lay = lay || layout(panel);
    const t = tree(panel);
    const w = wires(panel, lay);
    const terms = lay.terms;
    const lines = [];
    const add = (group, key, description, unit, qty, meta = {}) => {
      if (!qty) return;
      const ex = lines.find((l) => l.key === key);
      if (ex) ex.qty = round2(ex.qty + qty);
      else lines.push({ group, key, description, unit, qty: round2(qty), ...meta });
    };

    add("Шкаф и аксесоари", "enc:" + lay.type + ":" + lay.H + "x" + lay.W, lay.enclosure, "бр.", 1, { cat: "enclosure", enc: { type: lay.type, H: lay.H, W: lay.W, D: lay.D, rows: lay.rows.length + lay.termRows } });

    // Апаратура
    const groups = new Map();
    for (const d of panel.devices) {
      const k = deviceKey(d);
      if (!groups.has(k)) groups.set(k, { d, refs: [] });
      groups.get(k).refs.push(d.ref);
    }
    for (const { d, refs } of groups.values()) {
      add("Апаратура", "dev:" + deviceKey(d), describe(d), "бр.", refs.length, { cat: "device", device: d, refs });
      if (d.kind === "mccb" && /I\/O|дистанц|мотор/i.test(d.extra + " " + d.note)) {
        add("Апаратура", "dev:motor:" + d.ref, `Моторно задвижване за ${d.model || "мощностен прекъсвач"} (дистанционно вкл./изкл. „I/O“ – да се потвърди)`, "бр.", 1, { cat: "motor", device: d });
      }
    }

    // Шини и разпределение
    const roots = t.kids("");
    if (roots.length > 1) add("Шини и разпределение", "distblock", "Разпределителен блок 4P (L1, L2, L3, N), 125 A", "бр.", 1, { cat: "distblock" });
    const nCount = w.filter((x) => x.from === "N-шина" || x.to === "N-шина").length;
    const peCount = w.filter((x) => x.from === "PE-шина" || x.to === "PE-шина").length;
    const ways = (n) => [7, 12, 15, 21, 28, 36, 48, 60].find((x) => x >= n * 1.2) || Math.ceil(n * 1.2);
    add("Шини и разпределение", "nbar", `N шина (нулева) на изолатори, ${ways(nCount)} извода (заети ${nCount})`, "бр.", 1, { cat: "nbar", ways: ways(nCount) });
    add("Шини и разпределение", "pebar", `PE шина (заземителна), ${ways(peCount)} извода (заети ${peCount})`, "бр.", 1, { cat: "pebar", ways: ways(peCount) });
    let comb = 0;
    let combPoles = 0;
    for (const d of panel.devices) {
      if (d.kind !== "rcd") continue;
      const k = t.kids(d.ref).filter((x) => x.kind === "mcb" && polesOf(x) === 1);
      if (k.length > 1) {
        comb++;
        combPoles += k.length;
      }
    }
    add("Шини и разпределение", "comb1p", `Гребенна шина 1P (щифтова), отрязана по мярка – ${combPoles} полюса общо`, "бр.", comb, { cat: "comb" });

    // DIN шини и канали
    const railLen = round2(((lay.rows.length + lay.termRows) * lay.usable) / 1000);
    add("Шкаф и аксесоари", "din", "DIN шина TS35, перфорирана", "м", railLen, { cat: "din" });
    if (lay.type === "wall") {
      const ductLen = round2((lay.rows.length + lay.termRows + 1) * lay.usable / 1000 + 2 * (lay.H - 100) / 1000);
      add("Шкаф и аксесоари", "duct", "Кабелен канал перфориран 40×60 мм с капак", "м", ductLen, { cat: "duct" });
    }
    add("Шкаф и аксесоари", "blank", "Заглушки за свободни модули (лента 12 модула, отчупваща се)", "бр.", Math.ceil((lay.capacity - lay.modules) / 12), { cat: "blank" });

    // Клеми и консумативи
    const termGroups = {};
    for (const x of terms.list) {
      const k = `${x.size}|${x.conductor === "PE" ? "PE" : x.conductor === "N" ? "N" : "L"}`;
      termGroups[k] = (termGroups[k] || 0) + 1;
    }
    const tName = { L: "сива (фазова)", N: "синя (нулева)", PE: "жълто-зелена (PE), със заземяване към DIN шината" };
    for (const [k, q] of Object.entries(termGroups).sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]))) {
      const [size, typ] = k.split("|");
      add("Клеми и консумативи", "term:" + k, `Редова клема ${fmtMm2(size)} мм², ${tName[typ]}`, "бр.", q, { cat: "terminal", size: +size, ttype: typ });
    }
    for (const [size, q] of Object.entries(terms.endCovers)) add("Клеми и консумативи", "endcover:" + size, `Крайна капачка за клеми ${fmtMm2(size)} мм²`, "бр.", q, { cat: "endcover", size: +size });
    const strips = new Set(terms.list.map((x) => x.strip)).size;
    add("Клеми и консумативи", "endstop", "Крайна скоба (стопер) за DIN шина", "бр.", 2 * (lay.termRows + (strips > 1 ? 1 : 0)), { cat: "endstop" });
    add("Клеми и консумативи", "sep", "Разделителна плоча (сепаратор) между групи клеми (вход / полета)", "бр.", (strips > 1 ? 1 : 0) + terms.fieldChanges.length, { cat: "separator" });
    const bridgeBy = {};
    for (const b of terms.bridges) {
      const k = `${b.size}|${b.poles}`;
      bridgeBy[k] = (bridgeBy[k] || 0) + 1;
    }
    for (const [k, q] of Object.entries(bridgeBy)) {
      const [size, poles] = k.split("|");
      add("Клеми и консумативи", "bridge:" + k, `Мостче за клеми ${fmtMm2(size)} мм², ${poles}-полюсно (N на група под ДТЗ)`, "бр.", q, { cat: "bridge", size: +size, poles: +poles });
    }
    add("Клеми и консумативи", "markers", `Маркировка за клеми (лента по 10 бр.), ${terms.list.length} клеми`, "лента", Math.ceil(terms.list.length / 10), { cat: "marker" });

    // Проводници
    const wireBy = {};
    for (const x of w) {
      const k = `${x.size}|${x.color}`;
      wireBy[k] = (wireBy[k] || 0) + x.length;
    }
    for (const [k, m] of Object.entries(wireBy).sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]))) {
      const [size, color] = k.split("|");
      add("Проводници и консумативи", "wire:" + k, `Проводник ПВ-А2 (H07V-K) ${fmtMm2(size)} мм², ${color}`, "м", Math.ceil(m * 1.1), { cat: "wire", size: +size, color });
    }
    const ferr = {};
    for (const x of w) ferr[x.size] = (ferr[x.size] || 0) + 2;
    for (const [size, q] of Object.entries(ferr)) add("Проводници и консумативи", "ferrule:" + size, `Кабелни накрайници (гилзи) ${fmtMm2(size)} мм², изолирани`, "бр.", Math.ceil(q * 1.1), { cat: "ferrule", size: +size });
    add("Проводници и консумативи", "wiremark", "Маркировка за проводници (пръстени)", "бр.", w.length * 2, { cat: "wiremarker" });

    // Табелки
    const lb = labels(panel);
    add("Табелки", "labels-dev", "Самозалепващи табелки за апаратите (по списъка с табелки)", "бр.", lb.length - 1, { cat: "label" });
    add("Табелки", "labels-panel", "Гравирана табела с името на таблото", "бр.", 1, { cat: "label-panel" });
    add("Табелки", "docpocket", "Джоб за документация (еднолинейна схема) на вратата", "бр.", 1, { cat: "docpocket" });
    return lines;
  }

  // ------------------------------------------------------------ КСС с цени по марка

  function kss(lines, brand, catalog) {
    const out = [];
    for (const l of lines) {
      const p = catalog.price(l, brand);
      out.push({ ...l, article: p.article || "", priceDesc: p.description || l.description, unitPrice: p.price, source: p.source || "", estimate: !!p.estimate, note: p.note || "" });
    }
    return out;
  }

  // ------------------------------------------------------------ Оферта от КСС

  // Компактен списък: "PC1–PC8, L1, L2" → съседни номера с еднакъв префикс се свиват в интервал.
  function compactIds(ids) {
    const out = [];
    let run = null;
    const flush = () => {
      if (!run) return;
      out.push(run.n2 - run.n1 >= 2 ? `${run.p}${run.n1}–${run.p}${run.n2}` : run.n1 === run.n2 ? `${run.p}${run.n1}` : `${run.p}${run.n1}, ${run.p}${run.n2}`);
      run = null;
    };
    for (const id of ids) {
      const m = String(id).match(/^(.*?)(\d+)$/);
      if (m && run && run.p === m[1] && +m[2] === run.n2 + 1) {
        run.n2 = +m[2];
        continue;
      }
      flush();
      if (m) run = { p: m[1], n1: +m[2], n2: +m[2] };
      else out.push(String(id));
    }
    flush();
    return out.join(", ");
  }

  // Как е означен апаратът на чертежа: "C60N, 1P, C16 A"
  function drawnAs(d) {
    const r = d.kind === "rcd" ? `${d.ratedA} A, ${d.sensitivityMa || 30} mA${d.rcdType ? ", " + d.rcdType : ""}` : d.ratedA ? `${["mcb", "rcbo"].includes(d.kind) ? d.curve : ""}${d.ratedA} A` : "";
    return [d.model, d.poles, r, d.kind === "spd" ? d.extra : ""].filter(Boolean).join(", ");
  }

  // Къде е апаратът: изводите (за автомати) или полето / какво защитава.
  function whereUsed(panel, refs) {
    const t = tree(panel);
    const ds = refs.map((r) => t.byRef.get(r)).filter(Boolean);
    const ids = ds.filter((d) => d.circuit).map((d) => d.circuit.id);
    if (ids.length === ds.length && ids.length) return "изводи " + compactIds(ids);
    const parts = [];
    const rcdKids = ds.filter((d) => d.kind === "rcd").flatMap((d) => t.kids(d.ref).map((k) => k.circuit?.id || k.ref));
    if (rcdKids.length) parts.push("пред изводи " + compactIds(rcdKids));
    for (const d of ds) {
      const kids = t.kids(d.ref);
      let w;
      if (d.kind === "rcd") continue;
      else if (d.kind === "spd") w = "катоден отводител";
      else if (kids.some((k) => k.kind === "spd")) w = "защита на катодния отводител";
      else if (d.field) w = (d.parent ? "" : "главен, ") + d.field;
      else w = d.parent ? "" : "главен";
      if (w && !parts.includes(w)) parts.push(w);
    }
    return parts.join("; ");
  }

  // Позиции за офертата: само от количествената сметка (bom) по разчетените апарати, с цени от каталога.
  // Нищо не се добавя „на око“: няма комплекти, диапазони или апарати, които ги няма на схемата.
  function offer(result, brand, catalog) {
    const b = catalog.BRANDS[brand] || catalog.BRANDS.schneider;
    const substitutions = [];
    const sections = result.panels.map((P) => {
      const items = kss(P.bom, brand, catalog).map((l) => {
        let description = (l.article ? l.article + " – " : "") + l.priceDesc;
        if (l.cat === "device" && l.device) {
          const where = whereUsed(P.panel, l.refs || []);
          description += `. На схемата: ${drawnAs(l.device)}${where ? "; " + where : ""}`;
          if (["mcb", "rcbo", "rcd", "mccb"].includes(l.device.kind) && l.device.ratedA && stdCurrent(l.device.ratedA) !== l.device.ratedA) {
            substitutions.push(`${P.panel.id}: ${drawnAs(l.device)} → ${stdCurrent(l.device.ratedA)} A (${l.device.ratedA} A не се произвежда в съвременните серии; да се потвърди селективността).`);
          }
        }
        return { description, unit: l.unit, quantity: l.qty, unitPrice: l.unitPrice, estimate: l.estimate };
      });
      return { name: `Табло ${P.panel.id} – апаратура ${b.name}`, items };
    });
    return { brand: b.name, sections, substitutions };
  }

  // Брой апарати по вид за проверка спрямо чертежа (използва се и в тестовете).
  function deviceCounts(panel) {
    const c = {};
    for (const d of panel.devices) {
      const k = d.kind === "mcb" || d.kind === "rcbo" ? `${d.kind} ${d.poles} ${d.curve}${d.ratedA}` : d.kind === "rcd" ? `rcd ${d.poles} ${d.ratedA}A ${d.rcdType}` : `${d.kind} ${d.poles} ${d.ratedA || ""}`.trim();
      c[k] = (c[k] || 0) + 1;
    }
    return c;
  }

  // ------------------------------------------------------------ SVG: разположение

  function esc(s) {
    return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  function svgLayout(panel, lay) {
    lay = lay || layout(panel);
    const W = lay.W;
    const H = lay.H;
    const m = 70;
    const mr = 150;
    const s = [];
    s.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-m} ${-m} ${W + m + mr} ${H + 2 * m + 40}" width="${W + m + mr}" height="${H + 2 * m + 40}" font-family="DejaVu Sans, Arial, sans-serif">`);
    s.push(`<rect x="${-m}" y="${-m}" width="${W + m + mr}" height="${H + 2 * m + 40}" fill="#fff"/>`);
    s.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#f2f2f2" stroke="#333" stroke-width="3"/>`);
    s.push(`<rect x="15" y="15" width="${W - 30}" height="${H - 30}" fill="#fbfbf6" stroke="#999" stroke-width="1"/>`);
    // размери
    s.push(`<line x1="0" y1="${-30}" x2="${W}" y2="${-30}" stroke="#000"/><text x="${W / 2}" y="${-38}" font-size="20" text-anchor="middle">${W} мм</text>`);
    s.push(`<line x1="${-30}" y1="0" x2="${-30}" y2="${H}" stroke="#000"/><text x="${-38}" y="${H / 2}" font-size="20" text-anchor="middle" transform="rotate(-90 ${-38} ${H / 2})">${H} мм</text>`);
    if (lay.type === "wall") {
      s.push(`<rect x="15" y="15" width="${DUCT}" height="${H - 30}" fill="#d9e2ec" stroke="#8aa"/>`);
      s.push(`<rect x="${W - 15 - DUCT}" y="15" width="${DUCT}" height="${H - 30}" fill="#d9e2ec" stroke="#8aa"/>`);
    }
    // N и PE шини
    const nb = lay.nBar;
    s.push(`<rect x="${nb.x}" y="${nb.y}" width="${nb.w}" height="${nb.h}" fill="#1e6fd9"/><text x="${nb.x + nb.w / 2}" y="${nb.y + 12}" font-size="12" fill="#fff" text-anchor="middle">N</text>`);
    const pb = lay.peBar;
    s.push(`<rect x="${pb.x}" y="${pb.y}" width="${pb.w}" height="${pb.h}" fill="#3a9a2a"/><text x="${pb.x + pb.w / 2}" y="${pb.y + 12}" font-size="12" fill="#fff" text-anchor="middle">PE</text>`);
    // редове
    lay.rows.forEach((row, ri) => {
      const y = row.y;
      s.push(`<rect x="${lay.x0 - 5}" y="${y + 35}" width="${lay.usable + 10}" height="20" fill="#c8c8c8"/>`);
      if (lay.type === "wall") s.push(`<rect x="${lay.x0 - 5}" y="${y + 95}" width="${lay.usable + 10}" height="45" fill="#d9e2ec" stroke="#8aa"/>`);
      s.push(`<text x="${W + 10}" y="${y + 50}" font-size="13" fill="#555">ред ${ri + 1}: ${row.modules}/${lay.cap} мод.</text>`);
    });
    for (const d of panel.devices) {
      const p = lay.pos.get(d.ref);
      if (!p) continue;
      const fill = { rcd: "#fff4d6", spd: "#fde2e2", mccb: "#e5e9f5" }[d.kind] || "#ffffff";
      s.push(`<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" fill="${fill}" stroke="#222" stroke-width="1.2"/>`);
      const lbl = d.circuit ? d.circuit.id : d.ref;
      const rating = d.kind === "spd" ? "SPD" : d.kind === "rcd" ? `ДТЗ ${d.ratedA}A` : `${d.curve}${d.ratedA}A`;
      const fs = p.w < 20 ? 8 : 11;
      if (p.w < 30) {
        s.push(`<text x="${p.x + p.w / 2}" y="${p.y + p.h / 2}" font-size="${fs}" text-anchor="middle" transform="rotate(-90 ${p.x + p.w / 2} ${p.y + p.h / 2})">${esc(lbl)} ${esc(rating)}</text>`);
      } else {
        s.push(`<text x="${p.x + p.w / 2}" y="${p.y + 30}" font-size="${fs}" text-anchor="middle">${esc(d.ref)}</text>`);
        s.push(`<text x="${p.x + p.w / 2}" y="${p.y + 48}" font-size="${p.w < 45 ? 9 : fs}" text-anchor="middle">${esc(rating)}</text>`);
        if (d.circuit) s.push(`<text x="${p.x + p.w / 2}" y="${p.y + 66}" font-size="${fs}" text-anchor="middle">${esc(lbl)}</text>`);
        if (d.kind === "mccb") s.push(`<text x="${p.x + p.w / 2}" y="${p.y + 90}" font-size="11" text-anchor="middle">${esc(d.model)}</text>`);
      }
    }
    // клеми
    for (let i = 0; i < lay.termRows; i++) {
      const y = lay.termY0 + i * ROW_PITCH;
      s.push(`<rect x="${lay.x0 - 5}" y="${y + 15}" width="${lay.usable + 10}" height="20" fill="#c8c8c8"/>`);
    }
    for (const x of lay.terms.list) {
      const p = lay.tpos.get(x.tag);
      const fill = x.conductor === "PE" ? "#7ec46b" : x.conductor === "N" ? "#7fb2f0" : "#d0d0d0";
      s.push(`<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" fill="${fill}" stroke="#555" stroke-width="0.5"/>`);
      if (x.no === 1 || x.no % 10 === 0) s.push(`<text x="${p.x + p.w / 2}" y="${p.y + p.h + 14}" font-size="10" text-anchor="middle">${esc(x.tag)}</text>`);
    }
    s.push(`<text x="0" y="${H + 35}" font-size="18">${esc(panel.id)} – разположение на апаратурата (изглед отпред, мм), ${esc(lay.type === "flush" ? "табло за вграждане" : "монтажна плоча")}</text>`);
    s.push(`<text x="0" y="${H + 60}" font-size="15" fill="#444">Апарати ${lay.modules} мод., капацитет ${lay.capacity} мод. (резерв ${lay.capacity - lay.modules} мод.), клеми ${lay.terms.list.length} бр.</text>`);
    s.push(`</svg>`);
    return s.join("");
  }

  // ------------------------------------------------------------ SVG: монтажна (многолинейна) схема

  // Връща масив от SVG страници: шини L1-L3, N, PE отгоре; апаратите на нива (вход → поле → ДТЗ → извод);
  // под всеки апарат с деца има изходна шина в цвета на фазите му; изводите слизат до клемите отдолу.
  function svgWiring(panel, lay, perPage = 22) {
    lay = lay || layout(panel);
    const t = tree(panel);
    const terms = lay.terms;
    const cols = panel.devices.slice();
    const levelOf = (d) => {
      let l = 0;
      let p = t.byRef.get(d.parent);
      while (p && l < 4) {
        l++;
        p = t.byRef.get(p.parent);
      }
      return l;
    };
    const maxLevel = Math.max(0, ...cols.map(levelOf));
    const LV = 120; // височина на ниво
    const yBus = { L1: 40, L2: 56, L3: 72, N: 88, PE: 104 };
    const yDevOf = (lvl) => 150 + lvl * LV;
    const ySubOf = (lvl) => yDevOf(lvl) + 78; // изходна шина под апарат на ниво lvl
    const yT = yDevOf(maxLevel) + 150;
    const H = yT + 90;
    const phs = (d) => (polesOf(d) >= 3 ? ["L1", "L2", "L3"] : [phasesOf(d, panel)[0] || "L1"]);
    const pages = [];
    for (let start = 0; start < cols.length; start += perPage) {
      const chunk = cols.slice(start, start + perPage);
      const cw = 70;
      const W = 170 + chunk.length * cw;
      const X = new Map(chunk.map((d, i) => [d.ref, 140 + i * cw]));
      const s = [];
      s.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="DejaVu Sans, Arial, sans-serif">`);
      s.push(`<rect width="${W}" height="${H}" fill="#fff"/>`);
      s.push(`<text x="10" y="20" font-size="14" font-weight="bold">${esc(panel.id)} – монтажна схема, лист ${pages.length + 1}</text>`);
      for (const [c, y] of Object.entries(yBus)) {
        s.push(`<line x1="70" y1="${y}" x2="${W - 10}" y2="${y}" stroke="${COLOR_HEX[c]}" stroke-width="3"/>`);
        s.push(`<text x="10" y="${y + 5}" font-size="12">${c === "L1" ? "L1 (вход)" : c}</text>`);
      }
      // изходни шини на родителите, които имат деца в този лист
      const parents = new Map();
      for (const d of chunk) {
        const p = t.byRef.get(d.parent);
        if (!p) continue;
        if (!parents.has(p.ref)) parents.set(p.ref, { p, xs: [] });
        parents.get(p.ref).xs.push(X.get(d.ref));
      }
      for (const { p, xs } of parents.values()) {
        const lvl = levelOf(p);
        const px = X.has(p.ref) ? X.get(p.ref) : 75;
        const x1 = Math.min(px, ...xs) - 10;
        const x2 = Math.max(px, ...xs) + 10;
        const y = ySubOf(lvl);
        phs(p).forEach((c, k) => s.push(`<line x1="${x1}" y1="${y + k * 6}" x2="${x2}" y2="${y + k * 6}" stroke="${COLOR_HEX[c]}" stroke-width="2"/>`));
        if (p.kind === "rcd") s.push(`<line x1="${x1}" y1="${y + 14}" x2="${x2}" y2="${y + 14}" stroke="${COLOR_HEX.N}" stroke-width="2"/>`);
        if (!X.has(p.ref)) s.push(`<text x="${x1}" y="${y - 4}" font-size="9" fill="#555">от ${esc(p.ref)}</text>`);
      }
      chunk.forEach((d) => {
        const x = X.get(d.ref);
        const lvl = levelOf(d);
        const yDev = yDevOf(lvl);
        const p = t.byRef.get(d.parent);
        const mine = phs(d);
        // захранване от шината отгоре или от изходната шина на родителя
        mine.forEach((c, k) => {
          const xx = x + k * 8 - (mine.length - 1) * 4;
          let yFrom = yBus[c];
          if (p) {
            const pk = phs(p).indexOf(c);
            yFrom = ySubOf(levelOf(p)) + Math.max(0, pk) * 6;
          }
          s.push(`<line x1="${xx}" y1="${yFrom}" x2="${xx}" y2="${yDev}" stroke="${COLOR_HEX[c]}" stroke-width="1.6"/>`);
          s.push(`<circle cx="${xx}" cy="${yFrom}" r="2.5" fill="${COLOR_HEX[c]}"/>`);
        });
        // нула на ДТЗ от N шината
        if (d.kind === "rcd" || d.poles === "3P+N" || d.poles === "4P" || d.poles === "1P+N") {
          const xx = x + 18;
          const fromRcd = p && p.kind === "rcd";
          const yFrom = fromRcd ? ySubOf(levelOf(p)) + 14 : yBus.N;
          s.push(`<line x1="${xx}" y1="${yFrom}" x2="${xx}" y2="${yDev}" stroke="${COLOR_HEX.N}" stroke-width="1.2"/>`);
          s.push(`<circle cx="${xx}" cy="${yFrom}" r="2.5" fill="${COLOR_HEX.N}"/>`);
        }
        const fill = { rcd: "#fff4d6", spd: "#fde2e2", mccb: "#e5e9f5" }[d.kind] || "#fff";
        s.push(`<rect x="${x - 26}" y="${yDev}" width="52" height="66" fill="${fill}" stroke="#222"/>`);
        s.push(`<text x="${x}" y="${yDev + 15}" font-size="11" text-anchor="middle" font-weight="bold">${esc(d.ref)}</text>`);
        const r1 = d.kind === "rcd" ? "ДТЗ" : d.kind === "spd" ? "SPD" : `${d.curve}${d.ratedA}A`;
        s.push(`<text x="${x}" y="${yDev + 30}" font-size="10" text-anchor="middle">${esc(r1)}</text>`);
        s.push(`<text x="${x}" y="${yDev + 44}" font-size="10" text-anchor="middle">${esc(d.poles)}</text>`);
        if (d.kind === "rcd") s.push(`<text x="${x}" y="${yDev + 58}" font-size="9" text-anchor="middle">${d.ratedA}A/${d.sensitivityMa}mA</text>`);
        if (d.kind === "spd") {
          s.push(`<line x1="${x}" y1="${yDev + 66}" x2="${x}" y2="${yDev + 90}" stroke="${COLOR_HEX.PE}" stroke-width="1.6"/>`);
          s.push(`<text x="${x}" y="${yDev + 102}" font-size="9" text-anchor="middle">→ PE шина</text>`);
        }
        // извод: L от апарата, N от ДТЗ/N шина, PE от PE шина → клемите
        const own = terms.list.filter((y) => y.device === d.ref);
        if (own.length) {
          own.forEach((y, k) => {
            const xx = x - (own.length - 1) * 6 + k * 12;
            const col = COLOR_HEX[y.conductor] || "#000";
            let fromY = yDev + 66;
            if (y.conductor === "PE") fromY = yBus.PE;
            else if (y.conductor === "N") fromY = p && p.kind === "rcd" ? ySubOf(levelOf(p)) + 14 : yBus.N;
            s.push(`<line x1="${xx}" y1="${fromY}" x2="${xx}" y2="${yT}" stroke="${col}" stroke-width="1.2" ${y.conductor === "PE" ? 'stroke-dasharray="5 3"' : ""}/>`);
            if (y.conductor !== "L1" && y.conductor !== "L2" && y.conductor !== "L3") s.push(`<circle cx="${xx}" cy="${fromY}" r="2" fill="${col}"/>`);
            s.push(`<rect x="${xx - 5}" y="${yT}" width="10" height="22" fill="${y.conductor === "PE" ? "#7ec46b" : y.conductor === "N" ? "#7fb2f0" : "#ddd"}" stroke="#444"/>`);
            s.push(`<text x="${xx + 3}" y="${yT + 28}" font-size="8" transform="rotate(90 ${xx + 3} ${yT + 28})">${esc(y.tag)}</text>`);
          });
          s.push(`<text x="${x}" y="${yT - 8}" font-size="9" text-anchor="middle">${fmtMm2(wireFor(d.ratedA))} мм²</text>`);
          if (d.circuit) s.push(`<text x="${x}" y="${yDev + 80}" font-size="10" text-anchor="middle" font-weight="bold">${esc(d.circuit.id)}</text>`);
        }
      });
      s.push(`<text x="10" y="${H - 10}" font-size="10" fill="#555">Цветове: L1 кафяв, L2 черен, L3 сив, N син, PE жълто-зелен (пунктир). Сечения на вътрешните проводници според защитата пред тях. Клеми: X0 вход, X1 изводи; N клемите на една ДТЗ са с мостче.</text>`);
      s.push(`</svg>`);
      pages.push(s.join(""));
    }
    return pages;
  }


  // ------------------------------------------------------------ Сливане на части

  // Големият лист се разчита на няколко вертикални ивици паралелно. parts е масив
  // { x0, x1, data } отляво надясно: x0/x1 – покритието на ивицата в % от ширината на листа,
  // data – отговорът на AI за нея (апаратите имат x, y в % от листа).
  // Резултатът е в същия формат като разчитане с една заявка.
  const LOOKALIKE = { А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", У: "Y", Х: "X", І: "I" };
  function panelKey(id) {
    return String(id || "").toUpperCase().replace(/[АВЕКМНОРСТУХІ]/g, (c) => LOOKALIKE[c]).replace(/[\s._–—-]+/g, "");
  }
  const median = (a) => {
    const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
    return v.length ? v[Math.floor(v.length / 2)] : NaN;
  };
  const clean = (s) => String(s ?? "").trim();
  const sameDevice = (a, b) => {
    if (a.kind !== b.kind) return false;
    const ca = clean(a.circuit?.id).toUpperCase();
    const cb = clean(b.circuit?.id).toUpperCase();
    if (ca || cb) return ca === cb;
    return (Number(a.ratedA) || 0) === (Number(b.ratedA) || 0) && (a.poles || "") === (b.poles || "");
  };

  function mergeParts(parts, opts = {}) {
    const zone = opts.zone ?? 2.5; // % – най-голяма разлика в x на един и същ апарат от две ивици
    const slack = opts.slack ?? 1.5; // % – допуск за x извън застъпването
    const near = opts.near ?? 6; // % – докъде се търси ДТЗ за апарат с parent "^rcd"
    const list = parts.filter((p) => p && p.data);
    const drawing = {};
    const issues = [];
    const panels = []; // { key, y, raw: {…}, items: [{ d, part, idx, x }] }

    // граници между съседните ивици – по средата на застъпването
    const bounds = list.map((p, i) => [
      i === 0 ? -Infinity : (list[i - 1].x1 + p.x0) / 2,
      i === list.length - 1 ? Infinity : (p.x1 + list[i + 1].x0) / 2,
    ]);

    list.forEach((part, pi) => {
      const data = part.data;
      for (const [k, v] of Object.entries(data.drawing || {})) {
        if (k === "notes") {
          for (const n of Array.isArray(v) ? v : []) if (clean(n) && !(drawing.notes || []).includes(clean(n))) (drawing.notes ||= []).push(clean(n));
        } else if (clean(v) && !clean(drawing[k])) drawing[k] = clean(v);
      }
      for (const t of data.issues || []) if (clean(t) && !issues.includes(clean(t))) issues.push(clean(t));

      for (const rp of data.panels || []) {
        const devs = Array.isArray(rp.devices) ? rp.devices : [];
        const y = median(devs.map((d) => Number(d.y)));
        const key = panelKey(rp.id);
        // същото табло: по означение, а ако то не се чете (празно / "?") – по височината на листа
        let P = key && key !== "?" ? panels.find((q) => q.key === key) : null;
        if (!P && Number.isFinite(y)) {
          const cand = panels
            .filter((q) => Number.isFinite(q.y) && Math.abs(q.y - y) < 12 && (!key || key === "?" || !q.parts.has(pi)))
            .sort((a, b) => Math.abs(a.y - y) - Math.abs(b.y - y))[0];
          if (cand && (!key || key === "?" || cand.key === "?" || !cand.key)) P = cand;
        }
        if (!P) {
          P = { key: key || "?", y, raw: {}, items: [], parts: new Set(), fieldTotals: [] };
          panels.push(P);
        }
        if ((!P.key || P.key === "?") && key && key !== "?") P.key = key;
        P.parts.add(pi);
        if (!Number.isFinite(P.y)) P.y = y;
        for (const k of ["id", "name", "mounting", "incomingCable", "incomingSource"]) {
          const v = clean(rp[k]);
          if (v && v !== "?" && !clean(P.raw[k])) P.raw[k] = v;
        }
        const hasTotals = (t) => t && Object.entries(t).some(([k, v]) => k !== "label" && Number(v));
        if (!hasTotals(P.raw.totals) && hasTotals(rp.totals)) P.raw.totals = rp.totals;
        for (const ft of rp.fieldTotals || []) {
          const lk = clean(ft?.label).toLowerCase();
          if (!P.fieldTotals.some((x) => clean(x.label).toLowerCase() === lk)) P.fieldTotals.push(ft);
        }
        devs.forEach((d, idx) => {
          const x = Number(d.x);
          P.items.push({ d, part: pi, idx, x: Number.isFinite(x) ? x : NaN, key: `${pi}:${clean(d.ref)}` });
        });
      }
    });

    let duplicates = 0;
    const out = panels.map((P, n) => {
      // 1) Повторения: апарат от застъпването на две съседни ивици. Остава този от ивицата,
      //    в чиято половина на застъпването е.
      const alias = new Map(); // ключ на премахнатия → ключ на оставения
      for (let pi = 0; pi + 1 < list.length; pi++) {
        const b = bounds[pi][1];
        // повторение може да е само апарат в застъпването, т.е. видим и в двете ивици
        const left = P.items.filter((it) => it.part === pi && !alias.has(it.key) && Number.isFinite(it.x) && it.x >= list[pi + 1].x0 - slack);
        const right = P.items.filter((it) => it.part === pi + 1 && !alias.has(it.key) && Number.isFinite(it.x) && it.x <= list[pi].x1 + slack);
        const pairs = [];
        // изводи под апарата (в същата ивица) – две ДТЗ с еднакви данни са различни, ако
        // под тях са различни изводи
        const under = (it) => new Set(P.items.filter((o) => o.part === it.part && clean(o.d.parent) === clean(it.d.ref) && clean(o.d.circuit?.id)).map((o) => clean(o.d.circuit.id).toUpperCase()));
        const disjoint = (a, b) => a.size && b.size && ![...a].some((x) => b.has(x));
        for (const l of left) for (const r of right) if (sameDevice(l.d, r.d) && !disjoint(under(l), under(r))) pairs.push([Math.abs(l.x - r.x), l, r]);
        pairs.sort((a, c) => a[0] - c[0]);
        const used = new Set();
        for (const [dx, l, r] of pairs) {
          if (dx > zone || used.has(l.key) || used.has(r.key)) continue;
          used.add(l.key);
          used.add(r.key);
          const keepLeft = (l.x + r.x) / 2 < b;
          const [keep, drop] = keepLeft ? [l, r] : [r, l];
          alias.set(drop.key, keep.key);
          // ако родителят се вижда само в другата ивица, ползваме нейния отговор
          const dp = clean(drop.d.parent);
          if (clean(keep.d.parent).startsWith("^") && dp && !dp.startsWith("^")) keep.alt = `${drop.part}:${dp}`;
          if (!clean(keep.d.parent) && dp) keep.alt = null;
          // попълваме празните полета на оставения от повторението
          for (const k of ["model", "curve", "extra", "field", "busLabel", "rcdType"]) if (!clean(keep.d[k]) && clean(drop.d[k])) keep.d = { ...keep.d, [k]: drop.d[k] };
          duplicates++;
        }
      }
      const kept = P.items.filter((it) => !alias.has(it.key));
      kept.sort((a, c) => a.part - c.part || a.idx - c.idx);
      const newRef = new Map(kept.map((it, i) => [it.key, `D${i + 1}`]));
      const resolve = (key) => {
        for (let k = key, i = 0; i < 5; i++) {
          if (newRef.has(k)) return newRef.get(k);
          if (!alias.has(k)) return "";
          k = alias.get(k);
        }
        return "";
      };

      // 2) parent: местен ref → нов ref; ако родителят е в друга ивица ("^…") – по позицията.
      const devices = kept.map((it) => ({ ...it.d, ref: newRef.get(it.key) }));
      const pending = [];
      kept.forEach((it, i) => {
        const p = clean(it.d.parent);
        const d = devices[i];
        const alt = it.alt ? resolve(it.alt) : "";
        if (!p) d.parent = "";
        else if (p.startsWith("^") && alt && alt !== d.ref) d.parent = alt;
        else if (!p.startsWith("^")) {
          const r = resolve(`${it.part}:${p}`);
          if (r && r !== d.ref) d.parent = r;
          else {
            // родителят е бил повторение без двойник или липсва – търсим по вида му
            const src = P.items.find((x) => x.key === `${it.part}:${p}`);
            pending.push([i, src ? src.d.kind : ""]);
          }
        } else pending.push([i, p.slice(1).toLowerCase()]);
      });
      // Обхват по x на всеки апарат заедно с вече свързаните под него – апарат от съседна
      // ивица се закача към този, чийто обхват е най-близо (ДТЗ над групата си, главния
      // прекъсвач на полето над цялото поле).
      const X = (j) => (Number.isFinite(kept[j].x) ? kept[j].x : (Math.max(bounds[kept[j].part][0], 0) + Math.min(bounds[kept[j].part][1], 100)) / 2);
      const idxOf = new Map(devices.map((d, j) => [d.ref, j]));
      const range = devices.map((d, j) => [X(j), X(j)]);
      const grow = (j, x) => {
        for (let k = j, n = 0; k != null && n < 20; n++) {
          range[k][0] = Math.min(range[k][0], x);
          range[k][1] = Math.max(range[k][1], x);
          k = idxOf.get(devices[k].parent);
        }
      };
      devices.forEach((d, j) => {
        if (d.parent && !d.parent.startsWith("^") && idxOf.has(d.parent)) grow(idxOf.get(d.parent), X(j));
      });
      const gap = (j, x) => (x < range[j][0] ? range[j][0] - x : x > range[j][1] ? x - range[j][1] : 0);
      const isPending = new Set(pending.map(([i]) => i));
      pending.sort((p1, p2) => X(p1[0]) - X(p2[0]));
      for (const [i, want] of pending) {
        const d = devices[i];
        const x = X(i);
        let best = -1;
        let bestScore = null;
        const consider = (j, score) => {
          const k = bestScore ? score.findIndex((v, n) => v !== bestScore[n]) : -1;
          if (!bestScore || (k >= 0 && score[k] < bestScore[k])) {
            best = j;
            bestScore = score;
          }
        };
        if (want === "rcd") {
          devices.forEach((c, j) => {
            if (j !== i && c.kind === "rcd" && gap(j, x) <= near) consider(j, [gap(j, x)]);
          });
        }
        if (best < 0) {
          devices.forEach((c, j) => {
            if (j === i || clean(c.parent) || isPending.has(j) || c.kind === "spd") return;
            // същото поле > неизвестно поле > друго поле; после видът от "^mccb"; после дали
            // под него вече има апарат от същия вид (главен прекъсвач на поле, а не напр.
            // самостоятелен прекъсвач само за катодния отводител); накрая разстоянието.
            const field = !clean(c.field) || !clean(d.field) ? 1 : sameField(c.field, d.field) ? 0 : 2;
            const kindMiss = want && want !== "rcd" && c.kind !== want ? 1 : 0;
            const sibling = devices.some((o, k) => k !== i && o.parent === c.ref && o.kind === d.kind) ? 0 : 1;
            consider(j, [field, kindMiss, sibling, gap(j, x)]);
          });
        }
        d.parent = best >= 0 ? devices[best].ref : "";
        if (best >= 0) grow(best, x);
      }

      // 3) Ред: всеки апарат след своя родител, братята отляво надясно (както при една заявка).
      // братята – по ивица, а в ивицата по реда на AI (по-надежден от x за съседни апарати)
      const pos = new Map(devices.map((d, i) => [d.ref, kept[i].part * 1e4 + kept[i].idx]));
      const byRef = new Map(devices.map((d) => [d.ref, d]));
      const kids = new Map();
      for (const d of devices) {
        const p = byRef.has(d.parent) && d.parent !== d.ref ? d.parent : "";
        if (!kids.has(p)) kids.set(p, []);
        kids.get(p).push(d);
      }
      const order = (a, b) => pos.get(a.ref) - pos.get(b.ref);
      const ordered = [];
      const seen = new Set();
      const walk = (ref) => {
        for (const d of (kids.get(ref) || []).sort(order)) {
          if (seen.has(d.ref)) continue;
          seen.add(d.ref);
          ordered.push(d);
          walk(d.ref);
        }
      };
      walk("");
      for (const d of devices) if (!seen.has(d.ref)) ordered.push(d); // цикъл – не би трябвало
      const renum = new Map(ordered.map((d, i) => [d.ref, `D${i + 1}`]));
      devices.length = 0;
      for (const d of ordered) {
        devices.push({ ...d, ref: renum.get(d.ref), parent: renum.get(d.parent) || "" });
      }
      for (const d of devices) {
        delete d.x;
        delete d.y;
      }
      return {
        id: P.raw.id || `Табло ${n + 1}`,
        name: P.raw.name || "",
        mounting: P.raw.mounting || "",
        incomingCable: P.raw.incomingCable || "",
        incomingSource: P.raw.incomingSource || "",
        totals: P.raw.totals || null,
        fieldTotals: P.fieldTotals,
        devices,
      };
    });
    return { drawing, panels: out.filter((p) => p.devices.length), issues, merge: { parts: list.length, duplicates } };
  }

  // ------------------------------------------------------------ Всичко наведнъж

  function analyze(extraction, catalog) {
    const n = normalize(extraction);
    const panels = n.panels.map((p) => {
      const lay = layout(p);
      const b = bom(p, lay);
      return {
        panel: p,
        checks: checks(p),
        layout: lay,
        terminals: lay.terms,
        wires: wires(p, lay),
        labels: labels(p),
        bom: b,
      };
    });
    return { drawing: n.drawing, issues: n.issues, panels };
  }

  return {
    normalize, mergeParts, panelKey, checks, layout, terminals, wires, labels, bom, kss, offer, deviceCounts, compactIds, analyze,
    svgLayout, svgWiring, describe, parseCable, stdCurrent, wireFor, terminalFor, polesOf, moduleWidth,
    COLORS, COLOR_HEX, STD_CURRENTS,
  };
});
