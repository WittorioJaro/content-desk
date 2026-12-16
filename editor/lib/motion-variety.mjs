// Deterministic repetition-avoidance engine for motion graphics selection, multi-beat sequence planning, and
// timeline variety auditing. Pure and zero-I/O: identical inputs + seed always produce identical rankings.
export const DEFAULT_VARIETY_POLICY = Object.freeze({
  // Window sizes (in graphic placements)
  sameTemplateWindow: 3,       // penalize reusing exact same template within last 3 graphics
  sameFamilyWindow: 2,         // penalize reusing same visual family within last 2 graphics
  sameMotionWindow: 1,         // penalize reusing same motion signature back-to-back
  sameCategoryStreak: 2,       // penalize >2 consecutive graphics in the same category
  minTemplateGapSec: 45,       // penalize reusing exact same template within 45s on the timeline

  // Deterministic penalty weights (relative to lexical relevance scores ~2..18)
  adjacentTemplatePenalty: 100.0,
  windowTemplatePenalty: 16.0,
  timeGapTemplatePenalty: 10.0,
  inEditRepeatPenalty: 6.5,
  adjacentFamilyPenalty: 10.5,
  windowFamilyPenalty: 4.5,
  adjacentMotionPenalty: 5.5,
  categoryStreakPenalty: 2.5,

  // Cross-project freshness (gentle, so relevance still dominates)
  historyUsePenalty: 0.75,
  historyUseCap: 4.5,
  recentProjectPenalty: 2.0,

  // Preferred template hint boost (without overriding adjacent duplicate protection)
  preferredBoost: 2.0,

  // Concentration threshold for auditMotionVariety (when >= 4 placements)
  maxTemplateShare: 0.4,
});

/** Deterministic 32-bit FNV-1a hash (unsigned integer). */
export function stableHash(input) {
  const s = String(input ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic float in [0, 1) derived from a string key. */
export function stableUnit(input) {
  return stableHash(input) / 4294967296;
}

function normalizePlacement(p, templatesById) {
  if (!p) return null;
  if (typeof p === 'string') {
    const tpl = templatesById?.get(p);
    return {
      id: null,
      template: p,
      family: tpl?.family || null,
      motion: tpl?.motion || null,
      category: tpl?.category || null,
      layer: tpl?.layer || null,
      at: null,
    };
  }
  const tplId = p.template || p.templateId || (p.id && templatesById?.has(p.id) ? p.id : null);
  const tpl = tplId ? templatesById?.get(tplId) : null;
  return {
    id: p.placementId || p.graphicId || p.id || null,
    template: tplId,
    family: p.family || tpl?.family || null,
    motion: p.motion || tpl?.motion || null,
    category: p.category || tpl?.category || null,
    layer: p.layer || tpl?.layer || null,
    at: Number.isFinite(Number(p.at)) ? Number(p.at) : null,
  };
}

/**
 * Stateful deterministic tracker for motion graphics variety across a single edit (plus cross-project history).
 * Feed existing timeline placements on construction, then `evaluate()` candidates and `record()` each pick.
 */
export class MotionVarietyTracker {
  constructor({ seed = 'default', policy = {}, existing = [], history = null, templatesById = null } = {}) {
    this.seed = String(seed || 'default');
    this.policy = { ...DEFAULT_VARIETY_POLICY, ...(policy || {}) };
    this.templatesById = templatesById || null;
    this.history = history && typeof history === 'object' ? history : { templates: {}, lastProject: null };
    this.placements = [];
    this.templateCounts = new Map();
    this.familyCounts = new Map();
    this.motionCounts = new Map();

    for (const item of existing || []) {
      const norm = normalizePlacement(item, this.templatesById);
      if (norm && norm.template) this._push(norm);
    }
  }

  _push(entry) {
    this.placements.push(entry);
    this.templateCounts.set(entry.template, (this.templateCounts.get(entry.template) || 0) + 1);
    if (entry.family) this.familyCounts.set(entry.family, (this.familyCounts.get(entry.family) || 0) + 1);
    if (entry.motion) this.motionCounts.set(entry.motion, (this.motionCounts.get(entry.motion) || 0) + 1);
  }

  /** Records a chosen template placement into the tracker. */
  record(templateOrEntry, { id = null, at = null } = {}) {
    const entry = typeof templateOrEntry === 'object' && templateOrEntry && templateOrEntry.format
      ? {
          id,
          template: templateOrEntry.id,
          family: templateOrEntry.family || null,
          motion: templateOrEntry.motion || null,
          category: templateOrEntry.category || null,
          layer: templateOrEntry.layer || null,
          at: Number.isFinite(Number(at)) ? Number(at) : null,
        }
      : normalizePlacement(
          typeof templateOrEntry === 'string' ? { template: templateOrEntry, id, at } : { ...templateOrEntry, id: id ?? templateOrEntry?.id, at: at ?? templateOrEntry?.at },
          this.templatesById,
        );
    if (entry && entry.template) this._push(entry);
    return entry;
  }

  /**
   * Evaluates a candidate template at the next slot (or explicit `slotIndex` / timeline `at` seconds).
   * Returns `{ total, relevance, penalty, tieBreaker, blocked, reasons, breakdown }`.
   */
  evaluate(candidate, { relevance = 0, slotIndex = this.placements.length, at = null, preferred = false } = {}) {
    const P = this.policy;
    const n = this.placements.length;
    const prev = n > 0 ? this.placements[n - 1] : null;
    const recentTpl = this.placements.slice(Math.max(0, n - P.sameTemplateWindow));
    const recentFam = this.placements.slice(Math.max(0, n - P.sameFamilyWindow));
    const recentMot = this.placements.slice(Math.max(0, n - P.sameMotionWindow));

    const breakdown = {};
    const reasons = [];
    let penalty = 0;
    let blocked = false;

    // 1. Exact template back-to-back / sliding window / timeline gap / total count
    if (prev && prev.template === candidate.id) {
      blocked = true;
      breakdown.adjacentTemplate = P.adjacentTemplatePenalty;
      penalty += P.adjacentTemplatePenalty;
      reasons.push(`same template as previous (${candidate.id})`);
    } else if (recentTpl.some((x) => x.template === candidate.id)) {
      breakdown.windowTemplate = P.windowTemplatePenalty;
      penalty += P.windowTemplatePenalty;
      reasons.push(`used within last ${P.sameTemplateWindow} graphics`);
    }

    if (Number.isFinite(Number(at)) && P.minTemplateGapSec > 0) {
      const tNow = Number(at);
      const near = this.placements.find(
        (x) => x.template === candidate.id && x.at != null && Math.abs(tNow - x.at) < P.minTemplateGapSec,
      );
      if (near) {
        breakdown.timeGapTemplate = P.timeGapTemplatePenalty;
        penalty += P.timeGapTemplatePenalty;
        reasons.push(`used ${Math.round(Math.abs(tNow - near.at))}s away (<${P.minTemplateGapSec}s)`);
      }
    }

    const priorUses = this.templateCounts.get(candidate.id) || 0;
    if (priorUses > 0) {
      const pUse = priorUses * P.inEditRepeatPenalty;
      breakdown.inEditRepeat = pUse;
      penalty += pUse;
      reasons.push(`already used ${priorUses}x in this edit`);
    }

    // 2. Visual family cooldown (prevents adjacent cards/charts that look too alike)
    if (candidate.family) {
      if (prev && prev.family === candidate.family) {
        breakdown.adjacentFamily = P.adjacentFamilyPenalty;
        penalty += P.adjacentFamilyPenalty;
        reasons.push(`same visual family as previous (${candidate.family})`);
      } else if (recentFam.some((x) => x.family === candidate.family)) {
        breakdown.windowFamily = P.windowFamilyPenalty;
        penalty += P.windowFamilyPenalty;
        reasons.push(`family ${candidate.family} used recently`);
      }
    }

    // 3. Motion signature cooldown (varies kinetic grammar across consecutive graphics)
    if (candidate.motion && recentMot.some((x) => x.motion === candidate.motion)) {
      breakdown.adjacentMotion = P.adjacentMotionPenalty;
      penalty += P.adjacentMotionPenalty;
      reasons.push(`same motion signature as previous (${candidate.motion})`);
    }

    // 4. Category streak penalty (discourage >N consecutive graphics in one category)
    if (candidate.category && P.sameCategoryStreak > 0 && n >= P.sameCategoryStreak) {
      const tail = this.placements.slice(n - P.sameCategoryStreak);
      if (tail.every((x) => x.category === candidate.category)) {
        breakdown.categoryStreak = P.categoryStreakPenalty;
        penalty += P.categoryStreakPenalty;
        reasons.push(`${P.sameCategoryStreak} consecutive "${candidate.category}" graphics`);
      }
    }

    // 5. Cross-project freshness (gentle bias toward fresh templates across videos)
    const histRec = this.history?.templates?.[candidate.id];
    if (histRec && histRec.uses > 0) {
      const hPen = Math.min(P.historyUseCap, histRec.uses * P.historyUsePenalty);
      breakdown.historyUses = Math.round(hPen * 100) / 100;
      penalty += hPen;
      if (this.history.lastProject && histRec.lastProject === this.history.lastProject) {
        breakdown.recentProject = P.recentProjectPenalty;
        penalty += P.recentProjectPenalty;
        reasons.push(`used in previous project (${histRec.lastProject})`);
      } else {
        reasons.push(`used ${histRec.uses}x in past projects`);
      }
    }

    const prefBonus = preferred ? P.preferredBoost : 0;
    // Small deterministic tie-breaker in [0, 0.05): never overrides real relevance or penalties,
    // but rotates equally-ranked templates deterministically across different seeds / slots.
    const tieBreaker = stableUnit(`${this.seed}|${slotIndex}|${candidate.id}`) * 0.05;
    const total = Math.round((relevance + prefBonus - penalty + tieBreaker) * 10000) / 10000;

    return {
      total,
      relevance: Math.round(relevance * 1000) / 1000,
      penalty: Math.round(penalty * 1000) / 1000,
      tieBreaker: Math.round(tieBreaker * 100000) / 100000,
      blocked,
      reasons,
      breakdown,
    };
  }

  snapshot() {
    return {
      seed: this.seed,
      count: this.placements.length,
      placements: this.placements.map((p) => ({ ...p })),
      templateCounts: Object.fromEntries(this.templateCounts),
      familyCounts: Object.fromEntries(this.familyCounts),
      motionCounts: Object.fromEntries(this.motionCounts),
    };
  }
}

function suggestAlternatives(current, neighbors, allTemplates, usedCounts, seed) {
  const forbiddenIds = new Set(neighbors.map((x) => x?.template).filter(Boolean));
  if (current.template) forbiddenIds.add(current.template);
  const forbiddenFamilies = new Set(neighbors.map((x) => x?.family).filter(Boolean));
  const forbiddenMotions = new Set(neighbors.map((x) => x?.motion).filter(Boolean));

  const pool = allTemplates.filter((t) => !forbiddenIds.has(t.id) && (!current.layer || t.layer === current.layer));
  const ranked = pool.map((t) => {
    let s = 0;
    if (current.category && t.category === current.category) s += 10;
    if (!forbiddenFamilies.has(t.family)) s += 4;
    if (!forbiddenMotions.has(t.motion)) s += 2;
    s -= (usedCounts.get(t.id) || 0) * 3;
    s += stableUnit(`${seed}|alt|${current.id || ''}|${t.id}`) * 0.05;
    return { id: t.id, score: s };
  });
  ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return ranked.slice(0, 3).map((x) => x.id);
}

/**
 * Audits an ordered list of graphic placements for template, visual-family, motion-signature, and concentration
 * repetition, returning deterministic replacement suggestions from `index`.
 */
export function auditMotionVariety(placements, index, { policy = {}, seed = 'audit' } = {}) {
  const P = { ...DEFAULT_VARIETY_POLICY, ...(policy || {}) };
  const allTemplates = Array.isArray(index)
    ? index
    : Object.values(index?.templates || {});
  const byId = new Map(allTemplates.map((t) => [t.id, t]));

  const norm = (placements || [])
    .map((p, idx) => {
      const n = normalizePlacement(p, byId);
      return n && n.template ? { ...n, _order: idx } : null;
    })
    .filter(Boolean);

  // Order by timeline time `at` when all placements provide timestamps; otherwise preserve input order.
  const allTimed = norm.length > 1 && norm.every((x) => x.at != null);
  const ordered = allTimed ? [...norm].sort((a, b) => a.at - b.at || a._order - b._order) : norm;

  const counts = new Map();
  for (const p of ordered) counts.set(p.template, (counts.get(p.template) || 0) + 1);

  const issues = [];
  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i];
    const prev = i > 0 ? ordered[i - 1] : null;
    const next = i + 1 < ordered.length ? ordered[i + 1] : null;
    const neighbors = [prev, next].filter(Boolean);

    if (prev && prev.template === cur.template) {
      issues.push({
        severity: 'error',
        code: 'ADJACENT_TEMPLATE',
        index: i,
        placementId: cur.id,
        template: cur.template,
        message: `${cur.id || `#${i + 1}`} repeats template "${cur.template}" back-to-back with ${prev.id || `#${i}`}`,
        alternatives: suggestAlternatives(cur, neighbors, allTemplates, counts, seed),
      });
    } else {
      const winStart = Math.max(0, i - P.sameTemplateWindow);
      const recentMatch = ordered.slice(winStart, i).find((x) => x.template === cur.template);
      const timeMatch = cur.at != null
        ? ordered.slice(0, i).find((x) => x.template === cur.template && x.at != null && (cur.at - x.at) < P.minTemplateGapSec)
        : null;
      if (recentMatch || timeMatch) {
        const ref = recentMatch || timeMatch;
        issues.push({
          severity: 'warning',
          code: 'WINDOW_TEMPLATE_REPEAT',
          index: i,
          placementId: cur.id,
          template: cur.template,
          message: `${cur.id || `#${i + 1}`} reuses template "${cur.template}" too soon after ${ref.id || 'an earlier graphic'}`,
          alternatives: suggestAlternatives(cur, neighbors, allTemplates, counts, seed),
        });
      }
    }

    if (prev && cur.family && prev.family === cur.family && prev.template !== cur.template) {
      issues.push({
        severity: 'warning',
        code: 'ADJACENT_FAMILY',
        index: i,
        placementId: cur.id,
        template: cur.template,
        message: `${cur.id || `#${i + 1}`} (${cur.template}) shares visual family "${cur.family}" back-to-back with ${prev.id || `#${i}`} (${prev.template})`,
        alternatives: suggestAlternatives(cur, neighbors, allTemplates, counts, seed),
      });
    }

    if (prev && cur.motion && prev.motion === cur.motion && prev.template !== cur.template) {
      issues.push({
        severity: 'warning',
        code: 'ADJACENT_MOTION',
        index: i,
        placementId: cur.id,
        template: cur.template,
        message: `${cur.id || `#${i + 1}`} (${cur.template}) shares motion signature "${cur.motion}" back-to-back with ${prev.id || `#${i}`} (${prev.template})`,
        alternatives: suggestAlternatives(cur, neighbors, allTemplates, counts, seed),
      });
    }
  }

  if (ordered.length >= 4) {
    for (const [tpl, cnt] of counts.entries()) {
      const share = cnt / ordered.length;
      if (share > P.maxTemplateShare) {
        const lastIdx = ordered.map((x) => x.template).lastIndexOf(tpl);
        const cur = ordered[lastIdx];
        const neighbors = [ordered[lastIdx - 1], ordered[lastIdx + 1]].filter(Boolean);
        issues.push({
          severity: 'warning',
          code: 'HIGH_CONCENTRATION',
          index: lastIdx,
          placementId: cur?.id || null,
          template: tpl,
          message: `template "${tpl}" makes up ${cnt}/${ordered.length} (${Math.round(share * 100)}%) of motion graphics`,
          alternatives: suggestAlternatives(cur || { template: tpl }, neighbors, allTemplates, counts, seed),
        });
      }
    }
  }

  const errorCount = issues.filter((x) => x.severity === 'error').length;
  const warnCount = issues.filter((x) => x.severity === 'warning').length;
  const score = Math.max(0, Math.round(100 - errorCount * 28 - warnCount * 10));
  const uniqueTemplates = counts.size;
  const uniqueFamilies = new Set(ordered.map((x) => x.family).filter(Boolean)).size;
  const uniqueMotions = new Set(ordered.map((x) => x.motion).filter(Boolean)).size;

  return {
    ok: errorCount === 0,
    score,
    issues,
    stats: {
      total: ordered.length,
      uniqueTemplates,
      uniqueFamilies,
      uniqueMotions,
      templateCounts: Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    },
  };
}
