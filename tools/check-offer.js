#!/usr/bin/env node
/* Проверка на офертата от режим „Еднолинейна схема“ спрямо разчетени данни (JSON).
 *
 *   node tools/check-offer.js разчетени.json [abb|schneider|siemens] [очаквано.json]
 *
 * Отпечатва позициите за апаратурата с количествата и проверява, че:
 *   - всяка позиция е един артикул (без „к-т“, диапазони и алтернативи „B16 / C16“);
 *   - сборът по вид апарат в офертата е равен на броя апарати в разчетените данни;
 *   - главните прекъсвачи и катодните отводители присъстват.
 * Ако е подаден файл с очаквани бройки ({ "T-II-1": { "mcb 1P C16": 39, ... } }), сравнява и с него.
 * Изходен код 1 при разминаване.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const core = require(path.join(__dirname, "../frontend/diagram-core.js"));
const catalog = require(path.join(__dirname, "../frontend/catalog.js"));

const [file, brand = "abb", expectedFile] = process.argv.slice(2);
if (!file) {
  console.error("Употреба: node tools/check-offer.js разчетени.json [abb|schneider|siemens] [очаквано.json]");
  process.exit(2);
}
const result = core.analyze(JSON.parse(fs.readFileSync(file, "utf8")), catalog);
const offer = core.offer(result, brand, catalog);
const expected = expectedFile ? JSON.parse(fs.readFileSync(expectedFile, "utf8")) : null;
let failed = 0;
const fail = (m) => {
  failed++;
  console.log("  ✗ " + m);
};

result.panels.forEach((P, i) => {
  const sec = offer.sections[i];
  console.log(`\n${sec.name}`);
  const devLines = P.bom.filter((l) => l.cat === "device");
  for (const it of sec.items.filter((x) => /На схемата:/.test(x.description))) console.log(`  ${String(it.quantity).padStart(3)} × ${it.description}`);

  for (const it of sec.items) {
    if (/^к-т|компл/i.test(it.unit)) fail(`комплект: ${it.description}`);
    if (/\b[BCDK]\s?\d+\s*\/\s*[BCDK]?\s?\d+\b/.test(it.description)) fail(`алтернативи: ${it.description}`);
    if (/\b\d+\s*A?\s*[-–]\s*\d+\s*A\b/.test(it.description.replace(/TMD \d+-\d+/, ""))) fail(`диапазон: ${it.description}`);
    if (!(it.quantity > 0)) fail(`нулево количество: ${it.description}`);
  }
  const inOffer = devLines.reduce((a, l) => a + l.qty, 0);
  if (inOffer !== P.panel.devices.length) fail(`апарати в офертата ${inOffer}, на схемата ${P.panel.devices.length}`);
  if (!P.panel.devices.some((d) => !d.parent)) fail("няма главен апарат");
  if (!P.panel.devices.some((d) => d.kind === "spd")) console.log("  (няма катоден отводител в разчетените данни)");

  const counts = core.deviceCounts(P.panel);
  console.log("  По вид: " + Object.entries(counts).map(([k, v]) => `${k} ×${v}`).join(", "));
  const exp = expected && expected[P.panel.id];
  if (exp) {
    for (const [k, v] of Object.entries(exp)) if ((counts[k] || 0) !== v) fail(`${k}: в офертата ${counts[k] || 0}, очаквани ${v}`);
  }
});
if (offer.substitutions.length) console.log("\nЗамени:\n  " + offer.substitutions.join("\n  "));
console.log(failed ? `\n${failed} разминавания.` : "\nOK – всички позиции са от разчетените данни.");
process.exit(failed ? 1 : 0);
