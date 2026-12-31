'use strict';

// 2027-01-01：BOM 物料价格/库存对比与最优搭配（默认在线查 LCSC / JLCPCB 公开接口，可溯源到 file/off）。
// 本模块只做只读查询与选型建议，不改写工程 BOM/器件属性；等效替代必须由工程师确认电气规格后再采用。

const fs = require('fs');
const path = require('path');
const https = require('https');
const common = require('./common');
const jlc = require('./jlc');

const BOM_QUOTE_SCHEMA = 'jlc-eda-live/bom-quote/v1';
const BOM_QUOTE_INPUT_SCHEMA = 'jlc-eda-live/bom-quote-input/v1';
const LCSC_DETAIL_URL = 'https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=';
const JLC_SEARCH_URL = 'https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList';
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 3;
const QUOTE_CURRENCY = 'USD';
const CHEAPER_RATIO = 0.9;

function txt(value) {
  return common.text(value);
}

function fin(value) {
  return common.finite(value);
}

function normalizeBomQuoteMode(value) {
  const raw = txt(value).toLowerCase();
  if (raw === 'off' || raw === 'disabled' || raw === 'false' || raw === '0' || raw === 'no' || raw === 'none') return 'off';
  if (raw === 'file' || raw === 'offline' || raw === 'local' || raw === 'input') return 'file';
  return 'online';
}

function normalizeLcscCode(value) {
  const raw = txt(value).toUpperCase();
  return /^C\d{3,}$/.test(raw) ? raw : null;
}

function splitDesignators(value) {
  return txt(value)
    .split(/[,，;；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseBomItems(snapshot) {
  const schBom = snapshot && snapshot.schematic && snapshot.schematic.bom;
  const pcbBom = snapshot && snapshot.pcb && snapshot.pcb.bom;
  const bom = schBom && schBom.ok && Array.isArray(schBom.rows) && schBom.rows.length
    ? schBom
    : (pcbBom && pcbBom.ok && Array.isArray(pcbBom.rows) ? pcbBom : null);
  if (!bom) return [];
  const items = [];
  bom.rows.forEach((row, index) => {
    if (!row || typeof row !== 'object') return;
    const designators = splitDesignators(row.Designator || row.Designators || row['位号'] || row.Reference);
    const quantityRaw = fin(row.Quantity !== undefined ? row.Quantity : row.Qty);
    const quantity = quantityRaw && quantityRaw > 0 ? Math.round(quantityRaw) : Math.max(1, designators.length);
    const value = txt(row.Value || row.Comment || row['值'] || row['规格']);
    const comment = txt(row.Comment || row.Value || row['值'] || row['规格']);
    const footprint = txt(row.Footprint || row['封装'] || row.Package);
    const manufacturerPart = txt(row['Manufacturer Part'] || row.ManufacturerPart);
    const manufacturer = txt(row.Manufacturer || row['制造商']);
    const supplierPart = txt(row['Supplier Part'] || row.SupplierPart || row.LCSC || row['供应商料号']);
    const supplier = txt(row.Supplier || row['供应商']);
    if (!designators.length && !value && !supplierPart) return;
    items.push({
      index,
      rowNo: txt(row['No.'] || row.No) || String(index + 1),
      designators,
      quantity,
      value,
      comment,
      footprint,
      manufacturerPart,
      manufacturer,
      supplierPart,
      supplier,
      lcscCode: normalizeLcscCode(supplierPart)
    });
  });
  return items;
}

function parsePassiveValue(raw) {
  const text = txt(raw).replace(/\s+/g, '');
  if (!text) return null;
  const cap = /^(\d+(?:\.\d+)?)([pnuµmμ]?)[fF]$/.exec(text);
  if (cap) {
    const scale = { p: 1e-12, n: 1e-9, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6, m: 1e-3, '': 1 };
    const farads = Number(cap[1]) * (scale[cap[2]] || 1);
    return { kind: 'capacitance', base: farads, unit: 'F', normalized: `${cap[1]}${cap[2] || ''}F` };
  }
  const res = /^(\d+(?:\.\d+)?)([kKmM]?)(?:Ω|ohm|Ohm|OHM|R|ω)$/.exec(text);
  if (res) {
    const scale = { k: 1e3, K: 1e3, m: 1e6, M: 1e6, '': 1 };
    const ohms = Number(res[1]) * (scale[res[2]] || 1);
    return { kind: 'resistance', base: ohms, unit: 'Ω', normalized: `${res[1]}${res[2] || ''}Ω` };
  }
  return null;
}

function findPassiveInText(raw) {
  const text = txt(raw);
  if (!text) return null;
  const cap = /(\d+(?:\.\d+)?)\s*([pnuµmμ]?)\s*F(?![A-Za-z])/.exec(text);
  if (cap) {
    const scale = { p: 1e-12, n: 1e-9, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6, m: 1e-3, '': 1 };
    const farads = Number(cap[1]) * (scale[cap[2]] || 1);
    return { kind: 'capacitance', base: farads, unit: 'F', normalized: `${cap[1]}${cap[2] || ''}F` };
  }
  const res = /(\d+(?:\.\d+)?)\s*([kKmM]?)\s*(?:Ω|ohm|Ohm|OHM)/.exec(text);
  if (res) {
    const scale = { k: 1e3, K: 1e3, m: 1e6, M: 1e6, '': 1 };
    const ohms = Number(res[1]) * (scale[res[2]] || 1);
    return { kind: 'resistance', base: ohms, unit: 'Ω', normalized: `${res[1]}${res[2] || ''}Ω` };
  }
  return null;
}

function parseSpecText(raw) {
  const text = txt(raw);
  const spec = {
    passive: findPassiveInText(text),
    voltage: null,
    dielectric: null,
    tolerance: null
  };
  const volt = /(\d+(?:\.\d+)?)\s*V(?![A-Za-z])/i.exec(text);
  if (volt) spec.voltage = Number(volt[1]);
  const diel = /\b(X5R|X7R|X7S|X6S|Y5V|C0G|NP0)\b/i.exec(text);
  if (diel) {
    const value = diel[1].toUpperCase();
    spec.dielectric = value === 'NP0' ? 'C0G' : value;
  }
  const tol = /±\s*(\d+(?:\.\d+)?)\s*%/.exec(text);
  if (tol) spec.tolerance = Number(tol[1]);
  return spec;
}

function valueKeyOf(spec) {
  if (!spec || !spec.passive) return null;
  return `${spec.passive.kind}:${Number(spec.passive.base.toPrecision(6))}`;
}

function normalizeFootprintToken(raw) {
  let text = txt(raw).toUpperCase().replace(/\s+/g, '');
  if (!text) return '';
  if (/^[CRL]\d{4}/.test(text)) text = text.slice(1);
  return text;
}

function footprintMatches(rowFootprint, candidateFootprint) {
  const row = normalizeFootprintToken(rowFootprint);
  const candidate = normalizeFootprintToken(candidateFootprint);
  if (!row || !candidate) return false;
  if (row === candidate) return true;
  const rowTokens = row.split(/[_\-/]+/).filter(Boolean);
  const candidateTokens = candidate.split(/[_\-/]+/).filter(Boolean);
  if (candidateTokens.some((token) => token.length >= 2 && rowTokens.includes(token))) return true;
  if (rowTokens.some((token) => token.length >= 2 && candidateTokens.includes(token))) return true;
  return false;
}

function normalizeLadders(rawLadders) {
  const list = [];
  for (const item of Array.isArray(rawLadders) ? rawLadders : []) {
    if (!item || typeof item !== 'object') continue;
    const minQty = fin(item.minQty !== undefined ? item.minQty
      : (item.startNumber !== undefined ? item.startNumber : item.ladder));
    const price = fin(item.price !== undefined ? item.price
      : (item.productPrice !== undefined ? item.productPrice : item.unitPrice));
    if (minQty === null || minQty <= 0 || price === null || price < 0) continue;
    list.push({ minQty: Math.round(minQty), price: common.round(price, 6) });
  }
  list.sort((left, right) => left.minQty - right.minQty);
  return list;
}

function effectiveUnitPrice(ladders, qty) {
  const list = normalizeLadders(ladders);
  if (!list.length) return null;
  const need = Math.max(1, Math.round(fin(qty) || 1));
  let chosen = list[0];
  for (const ladder of list) {
    if (ladder.minQty <= need) chosen = ladder;
  }
  return chosen.price;
}

function normalizeQuote(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: '未取得报价数据' };
  }
  const code = normalizeLcscCode(raw.code || raw.supplierPart || raw.componentCode) || txt(raw.code || raw.supplierPart).toUpperCase() || null;
  const ladders = normalizeLadders(raw.priceLadders || raw.componentPrices || raw.prices);
  const stockRaw = raw.stock !== undefined ? raw.stock : raw.stockNumber;
  const stock = fin(stockRaw);
  const error = txt(raw.error) || null;
  const ok = raw.ok === false
    ? false
    : (error ? false : (stock !== null || ladders.length > 0));
  if (!ok) {
    return {
      ok: false,
      code,
      error: error || (stock === 0 && !ladders.length ? '缺货且无价格阶梯' : '未取得库存/价格'),
      source: txt(raw.source) || null,
      fetchedAt: raw.fetchedAt || null
    };
  }
  const minBuyRaw = fin(raw.minBuyNumber !== undefined ? raw.minBuyNumber : raw.leastPatchNumber);
  return {
    ok: true,
    code,
    stock: stock === null ? null : Math.max(0, Math.round(stock)),
    priceLadders: ladders,
    minBuyNumber: minBuyRaw === null ? null : Math.max(1, Math.round(minBuyRaw)),
    productModel: txt(raw.productModel || raw.model || raw.componentModelEn) || null,
    brand: txt(raw.brand || raw.componentBrandEn) || null,
    footprint: txt(raw.footprint || raw.encapStandard || raw.componentSpecificationEn) || null,
    description: txt(raw.description || raw.productNameEn || raw.productKeyAttributes || raw.describe) || null,
    libraryType: txt(raw.libraryType || raw.componentLibraryType) || null,
    currency: txt(raw.currency) || QUOTE_CURRENCY,
    source: txt(raw.source) || null,
    sourceUrl: raw.sourceUrl || null,
    fetchedAt: raw.fetchedAt || null,
    error: null
  };
}

function buildCandidateSpec(item, quote, rawAlternative) {
  const alt = rawAlternative || {};
  const text = [
    alt.description, alt.name, alt.erpName, alt.specification, alt.model, alt.footprint,
    quote && quote.description, quote && quote.productModel
  ].filter(Boolean).map(txt).join(' ');
  const spec = parseSpecText(text);
  if (spec.voltage === null) {
    const direct = fin(alt.voltage);
    if (direct !== null) spec.voltage = direct;
  }
  if (!spec.dielectric) {
    const direct = txt(alt.dielectric).toUpperCase();
    if (direct) spec.dielectric = direct === 'NP0' ? 'C0G' : direct;
  }
  return spec;
}

// 候选等效判定：同规格同封装；电容额外要求耐压不低于现用料、介质相同；阻容精度不得放宽。
function evaluateAlternatives(item, currentQuote, rawAlternatives) {
  const rowPassive = parsePassiveValue(item && item.value);
  const currentSpec = parseSpecText([item && item.value, item && item.comment, currentQuote && currentQuote.description].filter(Boolean).join(' '));
  const itemSpec = {
    passive: rowPassive || currentSpec.passive,
    voltage: currentSpec.voltage,
    dielectric: currentSpec.dielectric,
    tolerance: currentSpec.tolerance
  };
  const itemPassive = itemSpec.passive;
  const currentCode = currentQuote && currentQuote.code ? currentQuote.code.toUpperCase() : null;
  const tested = [];
  for (const raw of Array.isArray(rawAlternatives) ? rawAlternatives : []) {
    if (!raw || typeof raw !== 'object') continue;
    const quote = normalizeQuote(raw);
    if (!quote.ok || !quote.code || !quote.priceLadders.length) continue;
    if (currentCode && quote.code.toUpperCase() === currentCode) continue;
    const stock = quote.stock === null ? 0 : quote.stock;
    if (stock <= 0) continue;
    const spec = buildCandidateSpec(item, quote, raw);
    const candidateFootprint = quote.footprint || raw.footprint || raw.specification || '';
    if (!footprintMatches(item && item.footprint, candidateFootprint)) continue;
    const reasons = [];
    let equivalent = true;
    if (itemPassive) {
      const key = valueKeyOf({ passive: itemPassive });
      const candKey = valueKeyOf(spec);
      if (!candKey || candKey !== key) {
        equivalent = false;
        reasons.push('规格不一致');
      }
      if (itemPassive.kind === 'capacitance') {
        if (itemSpec.voltage !== null) {
          if (spec.voltage === null) {
            equivalent = false;
            reasons.push('候选耐压未知');
          } else if (spec.voltage + 1e-9 < itemSpec.voltage) {
            equivalent = false;
            reasons.push(`耐压不足(${spec.voltage}V<${itemSpec.voltage}V)`);
          }
        }
        if (itemSpec.dielectric) {
          if (!spec.dielectric || spec.dielectric !== itemSpec.dielectric) {
            equivalent = false;
            reasons.push(`介质不一致(${spec.dielectric || '未知'}≠${itemSpec.dielectric})`);
          }
        }
      }
      if (itemSpec.tolerance !== null && spec.tolerance !== null && spec.tolerance > itemSpec.tolerance + 1e-9) {
        equivalent = false;
        reasons.push(`精度放宽(±${spec.tolerance}%>±${itemSpec.tolerance}%)`);
      }
    } else {
      const rowModel = txt(item && item.manufacturerPart).toUpperCase();
      const rowValue = txt(item && (item.comment || item.value)).toUpperCase();
      const probeText = [raw.description, raw.name, raw.erpName, raw.model, quote.description, quote.productModel]
        .filter(Boolean).map((value) => txt(value).toUpperCase()).join(' ');
      const needToken = rowModel && rowModel.length >= 3 ? rowModel : (rowValue && rowValue.length >= 3 ? rowValue : null);
      if (!needToken) {
        equivalent = false;
        reasons.push('缺料号/规格无法判定等效');
      } else if (!probeText.includes(needToken)) {
        equivalent = false;
        reasons.push('型号/规格不匹配');
      }
    }
    const qty = Math.max(1, fin(item && item.quantity) || 1);
    const unitPrice = effectiveUnitPrice(quote.priceLadders, qty);
    if (unitPrice === null) continue;
    tested.push({
      code: quote.code,
      model: quote.productModel || txt(raw.model) || null,
      brand: quote.brand || null,
      stock,
      footprint: candidateFootprint || null,
      libraryType: quote.libraryType || null,
      description: quote.description || txt(raw.description) || null,
      priceLadders: quote.priceLadders,
      unitPrice: common.round(unitPrice, 6),
      extendedCost: common.round(unitPrice * qty, 6),
      stockSufficient: stock >= qty,
      equivalent,
      ineligibleReasons: reasons,
      spec: {
        voltage: spec.voltage,
        dielectric: spec.dielectric,
        tolerance: spec.tolerance
      },
      source: quote.source || null
    });
  }
  const deduped = new Map();
  for (const candidate of tested) {
    const key = candidate.code.toUpperCase();
    if (!deduped.has(key) || candidate.stock > deduped.get(key).stock) deduped.set(key, candidate);
  }
  return [...deduped.values()]
    .filter((candidate) => candidate.equivalent)
    .sort((left, right) => (
      Number(right.stockSufficient) - Number(left.stockSufficient)
      || left.extendedCost - right.extendedCost
      || right.stock - left.stock
      || left.code.localeCompare(right.code)
    ))
    .slice(0, 6);
}

function recommendItem(item, currentRaw, evaluatedAlternatives) {
  const qty = Math.max(1, fin(item && item.quantity) || 1);
  const current = normalizeQuote(currentRaw);
  const currentUnit = current.ok ? effectiveUnitPrice(current.priceLadders, qty) : null;
  const currentExtended = currentUnit === null ? null : common.round(currentUnit * qty, 6);
  const currentStock = current.ok && current.stock !== null ? current.stock : null;
  const sufficient = evaluatedAlternatives.filter((alt) => alt.stockSufficient);
  const pool = sufficient.length ? sufficient : evaluatedAlternatives;
  const best = pool.length ? pool[0] : null;
  const base = {
    action: 'unknown',
    code: current.code || normalizeLcscCode(item && item.supplierPart) || null,
    unitPrice: currentUnit === null ? null : common.round(currentUnit, 6),
    extendedCost: currentExtended,
    stock: currentStock,
    currentUnitPrice: currentUnit === null ? null : common.round(currentUnit, 6),
    currentExtendedCost: currentExtended,
    savingsUsd: 0,
    reasons: []
  };
  if (!item || !txt(item.supplierPart)) {
    return Object.assign(base, { action: 'manual', reasons: ['BOM 行缺少供应商料号，无法报价'] });
  }
  if (!current.ok) {
    if (best) {
      return Object.assign(base, {
        action: 'replace-unavailable',
        code: best.code,
        unitPrice: best.unitPrice,
        extendedCost: best.extendedCost,
        stock: best.stock,
        reasons: [`现用料号未取得有效报价/库存（${current.error || '查询失败'}）；等效替代 ${best.code} 有库存 ${best.stock}`]
      });
    }
    return Object.assign(base, { action: 'manual', reasons: [`未取得现用料号报价/库存（${current.error || '查询失败'}），且无等效替代候选`] });
  }
  if (currentStock !== null && currentStock < qty) {
    const sufficientBest = sufficient.length ? sufficient[0] : null;
    if (sufficientBest) {
      return Object.assign(base, {
        action: 'replace-stock',
        code: sufficientBest.code,
        unitPrice: sufficientBest.unitPrice,
        extendedCost: sufficientBest.extendedCost,
        stock: sufficientBest.stock,
        savingsUsd: currentExtended === null ? 0 : common.round(currentExtended - sufficientBest.extendedCost, 6),
        reasons: [`现用料号库存 ${currentStock} 不足以覆盖需求 ${qty}；替代 ${sufficientBest.code} 库存 ${sufficientBest.stock}、成本 ${sufficientBest.extendedCost} ${QUOTE_CURRENCY}`]
      });
    }
    return Object.assign(base, { action: 'manual', reasons: [`现用料号库存 ${currentStock} 不足以覆盖需求 ${qty}，且无库存充足的等效替代`] });
  }
  if (best && currentExtended !== null
    && best.extendedCost <= currentExtended * CHEAPER_RATIO - 1e-9
    && (currentExtended - best.extendedCost) >= 0.01) {
    const savings = common.round(currentExtended - best.extendedCost, 6);
    return Object.assign(base, {
      action: 'replace-cheaper',
      code: best.code,
      unitPrice: best.unitPrice,
      extendedCost: best.extendedCost,
      stock: best.stock,
      savingsUsd: savings,
      reasons: [
        `等效替代 ${best.code} 单价 ${best.unitPrice} ${QUOTE_CURRENCY}（现用 ${base.unitPrice}），需求 ${qty} 个可省 ${savings} ${QUOTE_CURRENCY}（≥10%）`,
        `候选库存 ${best.stock}${best.libraryType ? `，JLCPCB 库类型 ${best.libraryType}` : ''}`
      ]
    });
  }
  return Object.assign(base, {
    action: 'keep',
    reasons: [
      `现用料号有报价且有足够库存（${currentStock === null ? '库存未知' : `库存 ${currentStock}`}，需求 ${qty}）`,
      best
        ? `最低等效替代 ${best.code} 成本 ${best.extendedCost} ${QUOTE_CURRENCY}，未达 10% 降本阈值`
        : '未检索到更高性价比等效替代'
    ]
  });
}

function optimizeBom(items, rowQuotes) {
  const list = Array.isArray(items) ? items : [];
  const quoteList = Array.isArray(rowQuotes) ? rowQuotes : [];
  const outItems = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    const entry = quoteList[index] || {};
    const current = normalizeQuote(Object.assign({}, entry.current || entry, {
      code: (entry.current && entry.current.code) || entry.supplierPart || item.supplierPart
    }));
    const rawAlternatives = entry.alternatives || (entry.current && entry.current.alternatives) || [];
    const alternatives = evaluateAlternatives(item, current, rawAlternatives);
    const qty = item.quantity;
    const recommendation = recommendItem(item, current, alternatives);
    const currentLadders = current.ok ? current.priceLadders : [];
    const currentUnit = current.ok ? effectiveUnitPrice(currentLadders, qty) : null;
    const currentExtended = currentUnit === null ? null : common.round(currentUnit * qty, 6);
    const quoteOut = current.ok ? {
      ok: true,
      code: current.code,
      stock: current.stock,
      stockSufficient: current.stock === null ? null : current.stock >= qty,
      unitPrice: currentUnit === null ? null : common.round(currentUnit, 6),
      extendedCost: currentExtended,
      currency: current.currency || QUOTE_CURRENCY,
      minBuyNumber: current.minBuyNumber,
      minOrderCost: current.minBuyNumber && currentUnit !== null
        ? common.round(current.minBuyNumber * currentUnit, 6)
        : null,
      productModel: current.productModel,
      brand: current.brand,
      footprint: current.footprint,
      description: current.description,
      libraryType: current.libraryType,
      source: current.source,
      fetchedAt: current.fetchedAt,
      error: null
    } : {
      ok: false,
      code: current.code || item.lcscCode || item.supplierPart || null,
      stock: null,
      stockSufficient: null,
      unitPrice: null,
      extendedCost: null,
      currency: QUOTE_CURRENCY,
      source: current.source || null,
      fetchedAt: current.fetchedAt || null,
      error: current.error || '未取得报价'
    };
    outItems.push({
      rowNo: item.rowNo,
      designators: item.designators,
      quantity: item.quantity,
      value: item.value,
      comment: item.comment,
      footprint: item.footprint,
      supplierPart: item.supplierPart,
      manufacturerPart: item.manufacturerPart,
      manufacturer: item.manufacturer,
      quote: quoteOut,
      alternatives: alternatives.map((alt) => ({
        code: alt.code,
        model: alt.model,
        brand: alt.brand,
        stock: alt.stock,
        footprint: alt.footprint,
        libraryType: alt.libraryType,
        description: alt.description,
        unitPrice: alt.unitPrice,
        extendedCost: alt.extendedCost,
        deltaUnitPrice: quoteOut.ok && quoteOut.unitPrice !== null
          ? common.round(alt.unitPrice - quoteOut.unitPrice, 6)
          : null,
        deltaExtendedCost: quoteOut.ok && quoteOut.extendedCost !== null
          ? common.round(alt.extendedCost - quoteOut.extendedCost, 6)
          : null,
        stockSufficient: alt.stockSufficient,
        spec: alt.spec
      })),
      recommendation
    });
  }
  const summary = {
    rowCount: outItems.length,
    totalQuantity: outItems.reduce((sum, item) => sum + (item.quantity || 0), 0),
    quotedCount: outItems.filter((item) => item.quote.ok).length,
    unknownCount: outItems.filter((item) => !item.quote.ok).length,
    outOfStockCount: outItems.filter((item) => item.quote.ok && item.quote.stock === 0).length,
    shortageCount: outItems.filter((item) => item.quote.ok && item.quote.stock !== null && item.quote.stock < item.quantity).length,
    keepCount: outItems.filter((item) => item.recommendation.action === 'keep').length,
    replaceCount: outItems.filter((item) => /^replace-/.test(item.recommendation.action)).length,
    manualCount: outItems.filter((item) => item.recommendation.action === 'manual').length,
    currentTotalUsd: null,
    recommendedTotalUsd: null,
    quotedCurrentSubtotalUsd: null,
    quotedRecommendedSubtotalUsd: null,
    savingsUsd: 0
  };
  const allQuoted = outItems.length > 0 && outItems.every((item) => item.quote.ok && item.quote.extendedCost !== null);
  const quotedRows = outItems.filter((item) => item.quote.ok && item.quote.extendedCost !== null);
  if (quotedRows.length) {
    const quotedCurrentTotal = quotedRows.reduce((sum, item) => sum + (item.quote.extendedCost || 0), 0);
    const quotedRecommendedTotal = quotedRows.reduce((sum, item) => {
      const replace = /^replace-/.test(item.recommendation.action);
      return sum + (replace ? (item.recommendation.extendedCost || 0) : (item.quote.extendedCost || 0));
    }, 0);
    summary.quotedCurrentSubtotalUsd = common.round(quotedCurrentTotal, 4);
    summary.quotedRecommendedSubtotalUsd = common.round(quotedRecommendedTotal, 4);
    summary.savingsUsd = common.round(quotedCurrentTotal - quotedRecommendedTotal, 4);
    if (allQuoted) {
      summary.currentTotalUsd = summary.quotedCurrentSubtotalUsd;
      summary.recommendedTotalUsd = summary.quotedRecommendedSubtotalUsd;
    }
  }
  return { items: outItems, summary };
}

function httpJson(url, options) {
  const o = options || {};
  const timeoutMs = fin(o.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const retries = fin(o.retries) === null ? 1 : Math.max(0, Math.round(o.retries));
  const method = (o.method || 'GET').toUpperCase();
  const body = o.body === undefined ? null : JSON.stringify(o.body);
  let attempt = 0;
  const runOnce = () => new Promise((resolve) => {
    const parsed = new URL(url);
    const headers = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      'Accept': 'application/json, text/plain, */*'
    }, o.headers || {});
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = https.request({
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      method,
      headers,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch (error) {
          resolve({ ok: false, status: res.statusCode, error: 'JSON 解析失败', raw: raw.slice(0, 200) });
          return;
        }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (error) => {
      resolve({ ok: false, status: 0, error: (error && error.message) || String(error) });
    });
    if (body !== null) req.write(body);
    req.end();
  });
  const loop = async () => {
    attempt += 1;
    const result = await runOnce();
    if (result.ok || attempt > retries) return Object.assign({ attempts: attempt }, result);
    return loop();
  };
  return loop();
}

function normalizeJlcCandidate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = normalizeLcscCode(raw.componentCode || raw.code);
  if (!code) return null;
  return {
    code,
    model: txt(raw.componentModelEn || raw.model) || null,
    brand: txt(raw.componentBrandEn || raw.brand) || null,
    name: txt(raw.erpComponentName || raw.name) || null,
    footprint: txt(raw.componentSpecificationEn || raw.footprint || raw.specification) || null,
    stock: fin(raw.stockCount !== undefined ? raw.stockCount : raw.stock),
    priceLadders: normalizeLadders(raw.componentPrices || raw.priceLadders),
    description: [raw.erpComponentName, raw.componentName, raw.describe, raw.componentTypeEn]
      .filter(Boolean).map(txt).join(' ').trim() || null,
    libraryType: txt(raw.componentLibraryType) || null,
    source: 'jlcpcb-search'
  };
}

async function fetchLcscDetail(code, options) {
  const o = options || {};
  const url = LCSC_DETAIL_URL + encodeURIComponent(code);
  const response = await httpJson(url, { timeoutMs: o.timeoutMs, retries: o.retries });
  if (!response.ok || !response.json) {
    return { ok: false, code, error: `LCSC 查询失败: ${response.error || `HTTP ${response.status}`}`, source: 'lcsc-detail', fetchedAt: jlc.localIso() };
  }
  const payload = response.json;
  const result = payload && payload.result;
  if (!result || typeof result !== 'object' || !Object.keys(result).length) {
    return { ok: false, code, error: payload && payload.msg ? txt(payload.msg) : 'LCSC 未收录该料号', source: 'lcsc-detail', fetchedAt: jlc.localIso() };
  }
  return normalizeQuote({
    code: result.productCode || code,
    stock: result.stockNumber,
    priceLadders: (result.productPriceList || []).map((row) => ({
      minQty: row.ladder,
      price: row.productPrice !== undefined ? row.productPrice : row.currencyPrice
    })),
    minBuyNumber: result.minBuyNumber,
    productModel: result.productModel,
    brand: result.brandNameEn,
    footprint: result.encapStandard,
    description: [result.productNameEn, result.productKeyAttributes].filter(Boolean).join(' '),
    currency: QUOTE_CURRENCY,
    source: 'lcsc-detail',
    sourceUrl: url,
    fetchedAt: jlc.localIso()
  });
}

async function fetchJlcSearchList(keyword, options) {
  const o = options || {};
  const response = await httpJson(JLC_SEARCH_URL, {
    method: 'POST',
    body: { keyword, currentPage: 1, pageSize: 20 },
    timeoutMs: o.timeoutMs,
    retries: o.retries
  });
  if (!response.ok || !response.json) {
    return { ok: false, list: [], error: response.error || `HTTP ${response.status}` };
  }
  const list = response.json && response.json.data && response.json.data.componentPageInfo
    ? response.json.data.componentPageInfo.list || []
    : [];
  return {
    ok: true,
    list: list.map(normalizeJlcCandidate).filter(Boolean),
    total: response.json && response.json.data && response.json.data.componentPageInfo
      ? response.json.data.componentPageInfo.total
      : list.length
  };
}

async function fetchCurrentQuote(code, options) {
  const lcsc = await fetchLcscDetail(code, options);
  if (lcsc.ok) return lcsc;
  const fallback = await fetchJlcSearchList(code, options);
  if (fallback.ok) {
    const exact = fallback.list.find((item) => item.code.toUpperCase() === code.toUpperCase());
    if (exact && exact.stock !== null && exact.stock > 0) {
      return normalizeQuote(Object.assign({}, exact, {
        source: 'jlcpcb-search',
        fetchedAt: jlc.localIso(),
        error: null
      }));
    }
    if (exact) {
      return {
        ok: false,
        code,
        error: `${lcsc.error || 'LCSC 未收录'}；JLCPCB 搜索到该料号但无可用库存（stock=${exact.stock === null ? '未知' : exact.stock}），不采用其参考价`,
        source: 'jlcpcb-search',
        fetchedAt: jlc.localIso()
      };
    }
  }
  return Object.assign({}, lcsc, {
    error: `${lcsc.error || 'LCSC 未收录'}；JLCPCB 搜索亦无有效报价${fallback.ok ? '' : `（${fallback.error || '查询失败'}）`}`,
    fetchedAt: jlc.localIso()
  });
}

function buildSearchKeyword(item, currentQuote) {
  const passive = parsePassiveValue(item && item.value);
  const packageToken = normalizeFootprintToken(item && item.footprint).split(/[_\-/]+/).filter(Boolean)[0] || '';
  if (passive) {
    return [item.value, packageToken].filter(Boolean).join(' ').trim();
  }
  const model = txt(item && item.manufacturerPart);
  if (model && model.length >= 3) return [model, packageToken].filter(Boolean).join(' ').trim();
  const comment = txt(item && (item.comment || item.value));
  if (comment && comment.length >= 3) return [comment, packageToken].filter(Boolean).join(' ').trim();
  const currentModel = txt(currentQuote && currentQuote.productModel);
  return currentModel;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = [];
  const count = Math.max(1, Math.min(limit || DEFAULT_CONCURRENCY, items.length || 1));
  for (let i = 0; i < count; i += 1) {
    runners.push((async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

function readInputFile(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`BOM 报价输入文件不存在: ${resolved}`);
  let parsed;
  try {
    parsed = jlc.readJson(resolved);
  } catch (error) {
    throw new Error(`BOM 报价输入文件读取失败: ${jlc.errorText(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('BOM 报价输入文件必须为 JSON 对象');
  }
  if (parsed.schema && parsed.schema !== BOM_QUOTE_INPUT_SCHEMA) {
    throw new Error(`BOM 报价输入文件 schema 必须为 ${BOM_QUOTE_INPUT_SCHEMA}`);
  }
  const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
  return { file: resolved, data: parsed, rows };
}

function fileQuotesByCode(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const code = normalizeLcscCode(row.supplierPart || row.code || row.componentCode);
    if (!code) continue;
    const alternatives = Array.isArray(row.alternatives) ? row.alternatives : [];
    map.set(code.toUpperCase(), {
      current: normalizeQuote(Object.assign({}, row, { code })),
      alternatives
    });
  }
  return map;
}

function buildResultShell(source) {
  return {
    schema: BOM_QUOTE_SCHEMA,
    generatedAt: jlc.localIso(),
    source,
    currency: QUOTE_CURRENCY,
    status: 'unknown',
    priceSourceNote: 'LCSC 商品详情接口（wmsc.lcsc.com/ftps/wm/product/detail）与 JLCPCB SMT 搜索接口（jlcpcb.com selectSmtComponentList）公开数据；价格单位 USD，实际价格/库存/最小起订量以下单时供应商页面为准。',
    warnings: [],
    items: [],
    summary: {
      rowCount: 0,
      totalQuantity: 0,
      quotedCount: 0,
      unknownCount: 0,
      outOfStockCount: 0,
      shortageCount: 0,
      keepCount: 0,
      replaceCount: 0,
      manualCount: 0,
      currentTotalUsd: null,
      recommendedTotalUsd: null,
      quotedCurrentSubtotalUsd: null,
      quotedRecommendedSubtotalUsd: null,
      savingsUsd: 0
    }
  };
}

async function collectBomQuote(input) {
  const o = input || {};
  const snapshot = o.snapshot || null;
  const options = o.options || {};
  const mode = normalizeBomQuoteMode(options.bomQuoteMode);
  const items = parseBomItems(snapshot);
  const shell = buildResultShell(mode);
  shell.inputFile = options.bomQuoteFile ? path.resolve(options.bomQuoteFile) : null;
  if (!items.length) {
    shell.status = 'not_applicable';
    shell.warnings.push('当前快照未取得 BOM 行数据，无法进行物料价格/库存对比。');
    return shell;
  }
  if (mode === 'off') {
    shell.status = 'disabled';
    shell.items = items.map((item) => ({
      rowNo: item.rowNo,
      designators: item.designators,
      quantity: item.quantity,
      value: item.value,
      comment: item.comment,
      footprint: item.footprint,
      supplierPart: item.supplierPart,
      manufacturerPart: item.manufacturerPart,
      manufacturer: item.manufacturer,
      quote: { ok: false, code: item.lcscCode || item.supplierPart || null, error: 'BOM 报价查询已关闭（--bom-quote off）', currency: QUOTE_CURRENCY },
      alternatives: [],
      recommendation: { action: 'unknown', code: item.lcscCode || item.supplierPart || null, reasons: ['未启用报价查询'] }
    }));
    shell.summary = optimizeBom(items, shell.items.map((item) => ({ current: item.quote, alternatives: [] }))).summary;
    return shell;
  }
  if (mode === 'file' || options.bomQuoteFile) {
    const fileMode = mode === 'file' ? 'file' : mode;
    const loaded = readInputFile(options.bomQuoteFile);
    shell.source = 'file';
    shell.inputFile = loaded.file;
    if (txt(loaded.data.currency)) shell.currency = txt(loaded.data.currency);
    if (txt(loaded.data.note)) shell.priceSourceNote = `${shell.priceSourceNote} 离线输入说明：${txt(loaded.data.note)}`;
    const byCode = fileQuotesByCode(loaded.rows);
    const rowQuotes = [];
    for (const item of items) {
      const code = item.lcscCode ? item.lcscCode.toUpperCase() : null;
      const found = code ? byCode.get(code) : null;
      if (found) {
        rowQuotes.push({ current: Object.assign({}, found.current, { code }), alternatives: found.alternatives });
      } else {
        // 允许输入文件按 supplierPart 之外的位号行号直接提供（仍只做只读引用）。
        const byPart = loaded.rows.find((row) => row && txt(row.supplierPart).toUpperCase() === txt(item.supplierPart).toUpperCase());
        rowQuotes.push(byPart
          ? { current: normalizeQuote(Object.assign({}, byPart, { code: byPart.supplierPart })), alternatives: byPart.alternatives || [] }
          : { current: { ok: false, code: item.lcscCode || item.supplierPart || null, error: '输入文件未提供该料号报价' }, alternatives: [] });
      }
    }
    const optimized = optimizeBom(items, rowQuotes);
    shell.items = optimized.items;
    shell.summary = optimized.summary;
    shell.status = optimized.summary.quotedCount > 0 ? 'ok' : 'unknown';
    if (optimized.summary.unknownCount > 0) shell.warnings.push(`${optimized.summary.unknownCount} 行未取得有效报价（输入文件缺行或查询失败）。`);
    void fileMode;
    return shell;
  }
  // online：先按料号并发查询现用物料价格/库存，再按规格+封装检索等效替代。
  const timeoutMs = fin(options.bomQuoteTimeoutMs) || DEFAULT_TIMEOUT_MS;
  const concurrency = Math.max(1, Math.min(8, Math.round(fin(options.bomQuoteConcurrency) || DEFAULT_CONCURRENCY)));
  const includeAlternatives = options.bomQuoteAlternatives !== false;
  const uniqueCodes = [...new Set(items.map((item) => item.lcscCode).filter(Boolean))];
  const quoteByCode = new Map();
  if (!uniqueCodes.length) {
    shell.warnings.push('BOM 行均缺少可查询的 LCSC 料号（Cxxxxxx），无法取得价格/库存。');
  }
  await mapLimit(uniqueCodes, concurrency, async (code) => {
    const quote = await fetchCurrentQuote(code, { timeoutMs, retries: 1 });
    quoteByCode.set(code.toUpperCase(), quote);
  });
  const itemCurrent = items.map((item) => {
    if (!item.lcscCode) {
      return { ok: false, code: null, error: '缺少 LCSC 料号（Cxxxxxx），无法查询价格/库存' };
    }
    return quoteByCode.get(item.lcscCode.toUpperCase())
      || { ok: false, code: item.lcscCode, error: '未查询到该料号报价' };
  });
  const altKeyOf = (item, current) => JSON.stringify([buildSearchKeyword(item, current), txt(item.footprint).toUpperCase(), txt(item.value || item.comment).toUpperCase()]);
  const altKeys = new Map();
  if (includeAlternatives) {
    items.forEach((item, index) => {
      const keyword = buildSearchKeyword(item, itemCurrent[index]);
      if (!keyword) return;
      const key = altKeyOf(item, itemCurrent[index]);
      if (!altKeys.has(key)) altKeys.set(key, { keyword, indexes: [] });
      altKeys.get(key).indexes.push(index);
    });
  }
  const altByItem = new Map();
  await mapLimit([...altKeys.entries()], concurrency, async ([key, info]) => {
    const search = await fetchJlcSearchList(info.keyword, { timeoutMs, retries: 1 });
    if (!search.ok) {
      shell.warnings.push(`替代料检索失败（keyword=${info.keyword}）：${search.error || '未知错误'}`);
      return;
    }
    for (const index of info.indexes) altByItem.set(index, search.list);
  });
  const rowQuotes = items.map((item, index) => ({
    current: itemCurrent[index],
    alternatives: altByItem.get(index) || []
  }));
  const optimized = optimizeBom(items, rowQuotes);
  shell.items = optimized.items;
  shell.summary = optimized.summary;
  shell.status = optimized.summary.quotedCount > 0 ? 'ok' : 'unknown';
  if (optimized.summary.unknownCount > 0) shell.warnings.push(`${optimized.summary.unknownCount} 行未取得有效报价（可能为定制料号/接口未收录/网络失败）。`);
  return shell;
}

module.exports = {
  BOM_QUOTE_SCHEMA,
  BOM_QUOTE_INPUT_SCHEMA,
  LCSC_DETAIL_URL,
  JLC_SEARCH_URL,
  QUOTE_CURRENCY,
  normalizeBomQuoteMode,
  normalizeLcscCode,
  parseBomItems,
  parsePassiveValue,
  parseSpecText,
  effectiveUnitPrice,
  normalizeLadders,
  normalizeQuote,
  normalizeJlcCandidate,
  evaluateAlternatives,
  recommendItem,
  optimizeBom,
  readInputFile,
  fileQuotesByCode,
  collectBomQuote
};
