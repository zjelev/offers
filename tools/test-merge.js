#!/usr/bin/env node
/* Проверка на сливането на паралелно разчетени ивици (DiagramCore.mergeParts).
 *
 *   node tools/test-merge.js [разчетени.json]
 *
 * Взема разчетени данни (по подразбиране – измислено табло, генерирано тук), нарежда
 * апаратите по листа, както биха били на еднолинейна схема, и симулира отговорите на AI
 * за 2, 3 и 4 ивици: апаратите от застъпването идват и в двете ивици, позициите са
 * с малка грешка, родител от друга ивица е "^rcd"/"^mccb", а означението на таблото
 * не се чете във всяка ивица. Слетият резултат трябва да съвпада с оригинала.
 * Изходен код 1 при разминаване.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const core = require(path.join(__dirname, "../frontend/diagram-core.js"));

function synthetic() {
  const panel = (id, groups) => {
    const devices = [];
    const add = (d) => {
      const ref = `D${devices.length + 1}`;
      devices.push({ ref, confidence: "high", poles: "1P", circuit: { id: "" }, ...d });
      return ref;
    };
    let n = 1;
    for (const g of groups) {
      const head = add({ parent: "", kind: g.head, poles: "3P", ratedA: 63, field: g.field, busLabel: "L1,L2,L3,N,PE" });
      for (const item of g.items) {
        if (item === "rcd") {
          const r = add({ parent: head, kind: "rcd", poles: "2P", ratedA: 40, sensitivityMa: 30, rcdType: "AC", field: g.field });
          for (let k = 0; k < 3; k++) add({ parent: r, kind: "mcb", curve: "C", ratedA: 16, field: g.field, circuit: { id: String(n++), consumer: "Контакти", phase: "L1" } });
        } else add({ parent: head, kind: "mcb", curve: "C", ratedA: 10, field: g.field, circuit: { id: String(n++), consumer: "Осветление", phase: "L2" } });
      }
    }
    return { id, name: `Табло ${id}`, incomingCable: "СВТ 5x10 mm2", devices };
  };
  return {
    drawing: { title: "Пробен лист", number: "E-0" },
    panels: [
      panel("Т-1", [
        { head: "mcb", field: "Поле Дежурно", items: ["rcd", "rcd", "mcb", "rcd"] },
        { head: "mccb", field: "Поле нормално", items: ["mcb", "mcb", "mcb", "mcb", "rcd", "rcd", "rcd", "rcd", "rcd", "rcd", "rcd"] },
      ]),
      panel("Т-2", [
        { head: "mcb", field: "Поле Дежурно", items: ["rcd", "rcd", "mcb", "mcb", "rcd"] },
        { head: "mccb", field: "Поле нормално", items: ["mcb", "mcb", "rcd", "rcd", "rcd", "rcd"] },
      ]),
    ],
    issues: [],
  };
}

// Позиции по листа: изводите са в колони отляво надясно, ДТЗ и главните апарати – над средата на своите.
function place(ex) {
  ex.panels.forEach((p, pi) => {
    const byRef = new Map(p.devices.map((d) => [d.ref, d]));
    const leaves = p.devices.filter((d) => !p.devices.some((c) => c.parent === d.ref));
    leaves.forEach((d, i) => (d.x = 22 + (70 * (i + 0.5)) / leaves.length));
    const xOf = (d) => {
      if (Number.isFinite(d.x)) return d.x;
      const kids = p.devices.filter((c) => c.parent === d.ref).map(xOf);
      return (d.x = kids.length ? kids.reduce((a, b) => a + b, 0) / kids.length : 22);
    };
    p.devices.forEach(xOf);
    p.devices.forEach((d) => (d.y = 25 + pi * 45 + (byRef.has(d.parent) ? 5 : 0)));
  });
}

// Отговорът на „AI“ за ивица [x0, x1].
function simulate(ex, x0, x1, pi, rnd) {
  const jitter = () => (rnd() - 0.5) * 1.2;
  return {
    drawing: pi === 0 ? ex.drawing : {},
    issues: [],
    panels: ex.panels.map((p) => {
      const vis = p.devices.filter((d) => d.x >= x0 - 0.3 && d.x <= x1 + 0.3);
      const local = new Map(vis.map((d, i) => [d.ref, `D${i + 1}`]));
      const byRef = new Map(p.devices.map((d) => [d.ref, d]));
      const idVisible = x0 <= 25; // означението е вляво на таблото
      return {
        id: idVisible ? p.id : rnd() < 0.5 ? "?" : p.id.replace("Т", "T"),
        name: idVisible ? p.name : "",
        incomingCable: idVisible ? p.incomingCable : "",
        devices: vis.map((d) => ({
          ...d,
          ref: local.get(d.ref),
          parent: !d.parent ? "" : local.has(d.parent) ? local.get(d.parent) : "^" + byRef.get(d.parent).kind,
          field: x0 > 25 && rnd() < 0.3 ? "" : d.field,
          x: d.x + jitter(),
          y: d.y,
        })),
      };
    }).filter((p) => p.devices.length),
  };
}

function signature(p) {
  const idx = new Map(p.devices.map((d, i) => [d.ref, i]));
  return p.devices.map((d) => `${d.kind}/${d.ratedA}/${d.circuit?.id || ""}<-${d.parent ? idx.get(d.parent) : "-"}`);
}

const file = process.argv[2];
const original = file ? JSON.parse(fs.readFileSync(file, "utf8")) : synthetic();
place(original);
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
let failed = 0;

for (const n of [2, 3, 4]) {
  for (let run = 0; run < 5; run++) {
    // ивици с ~2.5% застъпване, както плочките (10% от 1600 px при ~9400 px лист)
    const parts = [];
    for (let i = 0; i < n; i++) {
      const a = (100 * i) / n;
      const b = (100 * (i + 1)) / n;
      const x0 = i === 0 ? 0 : a - 1.25;
      const x1 = i === n - 1 ? 100 : b + 1.25;
      parts.push({ x0, x1, data: simulate(original, x0, x1, i, rnd) });
    }
    const merged = core.mergeParts(JSON.parse(JSON.stringify(parts)));
    const label = `${n} ивици, опит ${run + 1}`;
    if (merged.panels.length !== original.panels.length) {
      failed++;
      console.log(`✗ ${label}: ${merged.panels.length} табла вместо ${original.panels.length}`);
      continue;
    }
    original.panels.forEach((p, i) => {
      const m = merged.panels[i];
      const a = signature(p);
      const b = signature(m);
      const diff = a.map((s, k) => (s === b[k] ? null : `#${k + 1}: ${s} ≠ ${b[k]}`)).filter(Boolean);
      const ok = core.panelKey(m.id) === core.panelKey(p.id) && a.length === b.length && !diff.length;
      if (!ok) {
        failed++;
        console.log(`✗ ${label}, ${p.id}: ${b.length}/${a.length} апарата, id ${m.id}; ${diff.slice(0, 5).join("; ")}`);
      }
    });
    if (run === 0) console.log(`${label}: обединени повторения ${merged.merge.duplicates}`);
  }
}
// Слетият резултат минава през анализа без грешки.
core.analyze(core.mergeParts([{ x0: 0, x1: 100, data: simulate(original, 0, 100, 0, rnd) }]));
console.log(failed ? `\n${failed} разминавания` : "\nСливането съвпада с оригинала във всички опити.");
process.exit(failed ? 1 : 0);
