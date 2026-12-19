/* Каталог и ценоразпис за КСС (количествено-стойностна сметка).
 *
 * ⚙ ТОВА Е ФАЙЛЪТ, КОЙТО ФИРМАТА ПОДДЪРЖА: сложете тук своите доставни цени и каталожни номера.
 * Цените са в EUR без ДДС. Стойностите по-долу са ОРИЕНТИРОВЪЧНИ:
 *   - source: "…" – цена от посочения публичен онлайн магазин (дребно, към датата);
 *   - estimate: true – оценка (по аналогия с най-близкия потвърден артикул), трябва да се провери.
 * Каталожен номер "" означава „за уточняване с доставчика“.
 * AI не измисля цени – КСС се смята само от този файл.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.CATALOG = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SRC = {
    se_c16: "aio.lv, A9F74116 – 4,95 € без ДДС (12.2026)",
    se_3p20: "aio.lv, A9F74320 – 15,28 € без ДДС (12.2026)",
    se_rcdA25: "aio.lv, A9Z01225 iID 2P 25A тип A – 43,38 € без ДДС (12.2026)",
    se_prd1: "aio.lv, A9L20501 iPRD 1P+N – 55,36 € без ДДС (12.2026)",
    abb_c16: "aio.lv, 2CDS251001R0164 S201-C16 – 9,08 € без ДДС (12.2026)",
    sie_c16: "aio.lv, 5SL6116-7 – 7,84 € без ДДС (12.2026)",
  };

  const BRANDS = {
    schneider: { name: "Schneider Electric", series: { mcb: "Acti9 iC60N", rcd: "Acti9 iID", spd: "Acti9 iPRD", mccb: "ComPacT NSX160F" } },
    abb: { name: "ABB", series: { mcb: "System pro M compact S200", rcd: "F200", spd: "OVR T2", mccb: "Tmax XT1" } },
    siemens: { name: "Siemens", series: { mcb: "SENTRON 5SL6", rcd: "SENTRON 5SV", spd: "SENTRON 5SD7", mccb: "SENTRON 3VA1" } },
  };

  // Автоматични прекъсвачи, крива C: цена за 1P по марка и ток + множител за полюсите.
  // Потвърдени са само 1P C16 (и 3P C20 за Schneider); останалото е оценка по аналогия.
  const MCB_1P = { schneider: 4.95, abb: 9.08, siemens: 7.84 };
  const MCB_POLE_FACTOR = { 1: 1, 2: 2.3, 3: 3.1, 4: 4.3 }; // 3P C20 Schneider = 15,28 € ≈ 3,1 × 4,95 €
  const MCB_HIGH_CURRENT = 1.8; // 50–63 A са по-скъпи

  function mcbArticle(brand, poles, curve, In) {
    const A = String(In).padStart(2, "0");
    if (curve !== "C") return "";
    if (brand === "schneider") return `A9F74${poles}${A}`;
    if (brand === "abb") return In <= 63 ? `2CDS25${poles}001R0${A}4` : "";
    if (brand === "siemens") return In <= 63 ? `5SL6${poles}${A}-7` : "";
    return "";
  }

  // ДТЗ (2P, 30 mA)
  const RCD = {
    schneider: {
      "A-SI|25": { article: "A9R61225", price: 75, estimate: true, note: "iID тип A-SI („si“ на схемата)" },
      "A|25": { article: "", price: 43.38, source: SRC.se_rcdA25 },
      "AC|40": { article: "A9R11240", price: 36, estimate: true },
      "AC|25": { article: "A9R11225", price: 34, estimate: true },
      "A|40": { article: "", price: 48, estimate: true },
    },
    abb: {
      "A-SI|25": { article: "", price: 78, estimate: true, note: "F202 A APR (повишена устойчивост) – еквивалент на „si“" },
      "A|25": { article: "", price: 46, estimate: true },
      "AC|40": { article: "2CSF202001R1400", price: 38, estimate: true, note: "F202 AC-40/0,03" },
      "AC|25": { article: "2CSF202001R1250", price: 36, estimate: true },
      "A|40": { article: "", price: 50, estimate: true },
    },
    siemens: {
      "A-SI|25": { article: "", price: 80, estimate: true, note: "5SV тип A „super-resistant“ (K) – еквивалент на „si“" },
      "A|25": { article: "", price: 47, estimate: true },
      "AC|40": { article: "5SV4314-0", price: 40, estimate: true },
      "AC|25": { article: "5SV4312-0", price: 38, estimate: true },
      "A|40": { article: "", price: 52, estimate: true },
    },
  };

  const SPD_3PN = {
    schneider: { article: "", price: 110, estimate: true, note: "iPRD 3P+N, тип 2 (по аналогия с 1P+N – " + SRC.se_prd1 + ")" },
    abb: { article: "", price: 120, estimate: true, note: "OVR T2 3N, тип 2" },
    siemens: { article: "", price: 125, estimate: true, note: "5SD7 тип 2, 3P+N" },
  };
  const MCCB_160 = {
    schneider: { price: 420, estimate: true, motor: 520 },
    abb: { price: 360, estimate: true, motor: 470 },
    siemens: { price: 390, estimate: true, motor: 500 },
  };

  // Мощностни прекъсвачи с потвърден каталожен номер. Изключвателната способност е за 380/415 V AC.
  const MCCB_ARTICLES = {
    abb: {
      "3P|80": { article: "1SDA066806R1", description: "Мощностен прекъсвач ABB Tmax XT1B 160 TMD 80-800 3P F F, Icu 18 kA при 415 V" },
    },
  };

  // Неутрални по марка позиции (шкафове, клеми, проводници…), еднакви за всички варианти.
  const TERM = { 2.5: 0.9, 4: 1.1, 6: 1.6, 10: 2.4, 16: 3.6, 35: 7.5, 50: 11, 70: 15, 95: 19 };
  const WIRE = { 1.5: 0.25, 2.5: 0.4, 4: 0.65, 6: 0.95, 10: 1.6, 16: 2.5, 25: 3.9, 35: 5.4, 50: 7.6, 70: 10.5, 120: 18 };
  const FERRULE = { 1.5: 0.03, 2.5: 0.04, 4: 0.06, 6: 0.08, 10: 0.12, 16: 0.18, 25: 0.3, 35: 0.4, 50: 0.6, 70: 0.8, 120: 1.4 };

  function enclosurePrice(enc) {
    if (!enc) return 300;
    if (enc.type === "flush") return 70 + 32 * enc.rows; // табло за вграждане, 24 мод./ред
    const m2 = (enc.H * enc.W) / 1e6;
    return Math.round(120 + 330 * m2 + (enc.D >= 300 ? 40 : 0)); // метален шкаф с монтажна плоча
  }

  function price(line, brand) {
    const b = BRANDS[brand] || BRANDS.schneider;
    const d = line.device;
    switch (line.cat) {
      case "device": {
        const n = { "1P": 1, "1P+N": 2, "2P": 2, "3P": 3, "3P+N": 4, "4P": 4 }[d.poles] || 1;
        if (d.kind === "mcb") {
          const In = std(d.ratedA);
          let p = MCB_1P[brand] * (MCB_POLE_FACTOR[n] || n) * (In >= 50 ? MCB_HIGH_CURRENT : 1);
          let source = "";
          let estimate = true;
          if (n === 1 && In === 16) {
            source = SRC[brand === "schneider" ? "se_c16" : brand === "abb" ? "abb_c16" : "sie_c16"];
            estimate = false;
          }
          if (brand === "schneider" && n === 3 && In === 20) {
            p = 15.28;
            source = SRC.se_3p20;
            estimate = false;
          }
          return {
            article: mcbArticle(brand, n, d.curve || "C", In),
            description: `Автоматичен прекъсвач ${b.series.mcb}, ${n}P, крива ${d.curve || "C"}, ${In} A${In !== d.ratedA ? ` (на схемата ${d.ratedA} A)` : ""}`,
            price: r2(p),
            source,
            estimate,
          };
        }
        if (d.kind === "rcd") {
          const t = d.rcdType || "AC";
          const In = std(d.ratedA);
          const e = RCD[brand][`${t}|${In}`] || { article: "", price: 45, estimate: true };
          return {
            article: e.article,
            description: `ДТЗ ${b.series.rcd}, ${d.poles}, ${In} A, ${d.sensitivityMa || 30} mA, тип ${t}${e.note ? " – " + e.note : ""}`,
            price: e.price,
            source: e.source || "",
            estimate: !!e.estimate,
          };
        }
        if (d.kind === "spd") {
          const e = SPD_3PN[brand];
          return { article: e.article, description: `Катоден отводител ${b.series.spd}, ${d.poles}, тип 2${e.note ? " – " + e.note : ""}`, price: e.price, estimate: true };
        }
        if (d.kind === "mccb") {
          const e = MCCB_160[brand];
          const known = (MCCB_ARTICLES[brand] || {})[`${d.poles}|${d.ratedA}`];
          if (known) return { article: known.article, description: known.description, price: e.price, estimate: true };
          return { article: "", description: `Мощностен прекъсвач ${b.series.mccb}, ${d.poles}, термомагнитна защита ${d.ratedA} A`, price: e.price, estimate: true };
        }
        return { article: "", description: line.description, price: 0, estimate: true, note: "няма цена в каталога" };
      }
      case "motor":
        return { article: "", description: `Моторно задвижване за ${b.series.mccb}`, price: MCCB_160[brand].motor, estimate: true };
      case "enclosure":
        return { article: "", description: line.description, price: enclosurePrice(line.enc), estimate: true };
      case "terminal":
        return { article: "", description: line.description, price: r2((TERM[line.size] || 2) * (line.ttype === "PE" ? 2.6 : 1)), estimate: true };
      case "endcover":
        return { price: 0.4, estimate: true };
      case "endstop":
        return { price: 0.8, estimate: true };
      case "separator":
        return { price: 0.9, estimate: true };
      case "bridge":
        return { price: r2(0.5 * (line.poles || 2)), estimate: true };
      case "marker":
        return { price: 0.6, estimate: true };
      case "wire":
        return { price: WIRE[line.size] || 1, estimate: true };
      case "ferrule":
        return { price: FERRULE[line.size] || 0.1, estimate: true };
      case "wiremarker":
        return { price: 0.05, estimate: true };
      case "distblock":
        return { price: 35, estimate: true };
      case "nbar":
        return { price: line.ways > 28 ? 22 : line.ways > 15 ? 15 : 9, estimate: true };
      case "pebar":
        return { price: line.ways > 15 ? 15 : 9, estimate: true };
      case "comb":
        return { price: 6, estimate: true };
      case "din":
        return { price: 3, estimate: true };
      case "duct":
        return { price: 4.5, estimate: true };
      case "blank":
        return { price: 2, estimate: true };
      case "label":
        return { price: 0.3, estimate: true };
      case "label-panel":
        return { price: 8, estimate: true };
      case "docpocket":
        return { price: 5, estimate: true };
      default:
        return { price: 0, estimate: true, note: "няма цена в каталога" };
    }
  }

  const STD = [1, 2, 3, 4, 6, 10, 13, 16, 20, 25, 32, 40, 50, 63, 80, 100, 125, 160];
  function std(a) {
    return STD.find((c) => c >= a) || a;
  }
  function r2(n) {
    return Math.round(n * 100) / 100;
  }

  // Труд (по желание се добавя към офертата)
  const LABOUR = { hourly: 30, minutesPerModule: 6, minutesPerWire: 4, minutesPerTerminal: 1.5, testingHours: 2 };

  return { BRANDS, price, LABOUR, sources: SRC };
});
