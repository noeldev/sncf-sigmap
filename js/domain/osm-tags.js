// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Noël Danjou

/**
 * osm-tags.js - OSM tag generation from SIGNAL_MAPPING entries.
 *
 * Extracts the tag-building logic from signal-mapping.js into a dependency-free
 * module so it can be shared between the main application and the validation tool.
 *
 * The fixme OSM tag value is always English — OSM tags are language-independent.
 *
 * Public API:
 *   buildNodeTags(feats, opts) -> Map<string, string>
 */

import { resolveGroupDefs, getMappingEntry } from './signal-types.js';
import { kmPointToDecimalKm } from './sncf-convert.js';

/**
 * Build the OSM tag key for a signal category.
 *
 * Single source of truth for the 'railway:signal:<cat>' prefix pattern.
 * Use this instead of inline string concatenation so the schema prefix is
 * never duplicated across modules.
 *
 * @param {string} cat  OSM category suffix, e.g. 'main', 'speed_limit'
 * @returns {string}    e.g. 'railway:signal:main'
 */
export function makeSignalCatKey(cat) {
    return `railway:signal:${cat}`;
}

/**
 * Return the full OSM :ref tag key for a signal type, or null when unmapped.
 * When the entry has a subcat, the ref sits under <cat>:<subcat>:ref.
 *
 * @param {string} signalType  GAIA key, e.g. 'CARRE', 'REP TGV'
 * @returns {string|null}      e.g. 'railway:signal:main:ref'
 *                             or   'railway:signal:train_protection:main:ref'
 */
export function getSignalId(signalType) {
    const entry = getMappingEntry(signalType);
    if (!entry) return null;
    const base = makeSignalCatKey(entry.cat);
    return entry.subcat ? `${base}:${entry.subcat}:ref` : `${base}:ref`;
}

// Variables of a caption template, computed from the SNCF data.
const CAPTION_VARIABLES = {
    // Kilometric point as decimal km, as in railway:position:exact ("223.799")
    kmPoint: p => kmPointToDecimalKm(p.kmPoint),
};

// {name} is the value of a variable; {name|n} is its number truncated (never
// rounded) to n decimals, with a decimal comma as on the French signs.
// Same notation and rules as the "completions" of the validator rule table
// (FrenchRailwaySignalling, TagTemplate), so the validator, the MapRoulette
// challenge and the bot compute the same captions.
const RE_CAPTION_PLACEHOLDER = /\{(\w+)(?:\|(\d))?\}/g;
const RE_PLAIN_NUMBER = /^(-?)(\d+)(?:\.(\d+))?$/;

/**
 * Fill a caption template (mapping.caption, e.g. "Km {kmPoint|1}") with the
 * values of a signal. Returns null when a variable is unknown, has no value,
 * or is not a plain number where decimals are asked, so that no partial
 * caption is exported.
 * @param {string} template
 * @param {object} p  normalized signal properties
 * @returns {string|null}
 */
function _buildCaption(template, p) {
    let complete = true;
    const caption = template.replace(RE_CAPTION_PLACEHOLDER, (_, name, decimals) => {
        const raw = CAPTION_VARIABLES[name]?.(p);
        const value = decimals === undefined ? raw : _truncateNumber(raw, Number(decimals));
        if (value == null || value === '') complete = false;
        return value ?? '';
    });
    return complete ? caption : null;
}

/**
 * Truncate a plain decimal number by text, so no rounding can change a digit,
 * and write it with a decimal comma: ("223.799", 1) -> "223,7",
 * ("223", 1) -> "223,0", ("-0.05", 1) -> "0,0" (no sign when every written
 * digit is zero). Returns null when the value is not a plain number.
 * @param {string|null|undefined} value
 * @param {number} decimals
 * @returns {string|null}
 */
function _truncateNumber(value, decimals) {
    const m = RE_PLAIN_NUMBER.exec(value ?? '');
    if (!m) return null;
    const [, minus, integer, fraction = ''] = m;
    const kept = fraction.padEnd(decimals, '0').slice(0, decimals);
    const sign = minus && /[1-9]/.test(integer + kept) ? '-' : '';
    return decimals === 0 ? sign + integer : `${sign}${integer},${kept}`;
}

/**
* Build the complete OSM tag Map for a node group.
 *
 * Tags written for every node:
 *   railway=signal
 *   railway:position:exact    - kilometric point as decimal km
 *   railway:signal:direction  - forward | backward | both
 *   railway:signal:position   - left | right | bridge
 *
 * For each mapped signal in the group (resolved via resolveSignalDef):
 *   - Luminous signals use the standard luminous definition (form:light, shape, states…).
 *   - Mechanical combos (CARRE+A+RR30, A+D) use the mechanical definition (form:sign only).
 *   - R30 and RR30 always resolve to their mechanical definition regardless of co-location.
 *   railway:signal:<cat>=<type>
 *   railway:signal:<cat>:<property>=<value>   (from mapping.properties)
 *   railway:signal:<cat>:ref=<networkId>
 *   railway:signal:<cat>:caption=<caption>     (from mapping.caption, e.g. "Km {kmPoint|1}")
 *
 * For unmapped signals:
 *   fixme=Unavailable specs: '<type>' (<networkId>)
 *
  * @param {Array<{ p: object }>} nodeFeats
 *   Signals belonging to this OSM node.
 * @param {{ isMech?: boolean }} opts
 *   isMech: pre-computed mechanical flag for this location, produced by
 *   groupFeats(). When true, resolveGroupDefs() selects mechanical properties
 *   for signals that have a mechanical section (CARRE, A, D) and uses
 *   form=sign instead of form=light.
 * @returns {Map<string, string>}
 */
export function buildNodeTags(nodeFeats, { isMech = false } = {}) {
    const tags = new Map();
    const first = nodeFeats[0].p;

    tags.set('railway', 'signal');
    tags.set('railway:position:exact', kmPointToDecimalKm(first.kmPoint));
    if (first.direction !== 'unknown') tags.set('railway:signal:direction', first.direction);
    if (first.placement !== 'unknown') tags.set('railway:signal:position', first.placement);

    const defs = resolveGroupDefs(nodeFeats, isMech);
    const unsupported = new Map();

    for (const feat of nodeFeats) {
        const { signalType, networkId } = feat.p;
        const def = defs.get(signalType);

        if (def) {
            const catPrefix = makeSignalCatKey(def.cat);
            // propPrefix is where properties and :ref live.
            // Without subcat: railway:signal:<cat>
            // With subcat:    railway:signal:<cat>:<subcat>
            const propPrefix = def.subcat ? `${catPrefix}:${def.subcat}` : catPrefix;

            tags.set(catPrefix, def.type);
            if (def.subcat) tags.set(propPrefix, def.subtype);   // e.g. train_protection:main=ETCS:stop_marker

            for (const [k, v] of Object.entries(def.properties ?? {})) {
                tags.set(`${propPrefix}:${k}`, v);
            }
            if (networkId) tags.set(`${propPrefix}:ref`, networkId);
            const caption = def.caption && _buildCaption(def.caption, feat.p);
            if (caption) tags.set(`${propPrefix}:caption`, caption);
        } else {
            if (!unsupported.has(signalType)) unsupported.set(signalType, []);
            if (networkId) unsupported.get(signalType).push(networkId);
        }
    }

    if (unsupported.size > 0) {
        const items = [...unsupported.entries()].map(([type, ids]) =>
            `'${type}'` + (ids.length ? ` (${ids.join(', ')})` : '')
        );
        tags.set('fixme', `Unavailable specs: ${items.join('; ')}`);
    }

    tags.set('source', 'SNCF - 03/2022');
    return tags;
}
