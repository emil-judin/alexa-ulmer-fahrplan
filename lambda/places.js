/* *
 * Feste Ortsliste (FR-P1) und Auflösung von Orten aus dem PLACE-Slot,
 * inklusive eigener Spitznamen der Nutzer (FR-P3, FR-P4).
 * Wird auch von scripts/build-model.js für das Interaktionsmodell verwendet.
 * */
const PLACES = {
    arbeit: { label: 'Arbeit', to: 'zur Arbeit', synonyms: ['Büro', 'Job', 'Firma', 'Arbeitsplatz'] },
    uni: { label: 'Uni', to: 'zur Uni', synonyms: ['Universität', 'Hochschule', 'Vorlesung'] },
    schule: { label: 'Schule', to: 'zur Schule', synonyms: ['Berufsschule'] },
    stadt: { label: 'Stadt', to: 'in die Stadt', synonyms: ['Innenstadt', 'Zentrum', 'Stadtmitte', 'City'] },
    bahnhof: { label: 'Bahnhof', to: 'zum Bahnhof', synonyms: ['Hauptbahnhof', 'Hbf'] },
    sport: { label: 'Sport', to: 'zum Sport', synonyms: ['Training', 'Fitnessstudio', 'Gym', 'Verein'] },
    einkaufen: { label: 'Einkaufen', to: 'zum Einkaufen', synonyms: ['Supermarkt', 'Shopping', 'Einkauf'] },
    arzt: { label: 'Arzt', to: 'zum Arzt', synonyms: ['Doktor', 'Praxis'] },
    freunde: { label: 'Freunde', to: 'zu deinen Freunden', userTo: 'zu meinen Freunden', synonyms: ['Kumpels'] },
    familie: { label: 'Familie', to: 'zu deiner Familie', userTo: 'zu meiner Familie', synonyms: ['Eltern', 'Oma', 'Opa'] }
};

// Wörter, die Alexa manchmal mit in den Slot-Wert übernimmt ("zur arbeit", "meine uni")
const FILLER_WORDS = /^(zur|zum|zu|in|ins|nach|die|der|den|dem|das|meine|meiner|meinen|meinem|mein)\s+/;

function normalize(text) {
    let result = String(text || '').toLowerCase().trim();
    let previous;
    do {
        previous = result;
        result = result.replace(FILLER_WORDS, '');
    } while (result !== previous);
    return result;
}

// Feste Namen eines Ortes (Label und eingebaute Synonyme), normalisiert
function builtinNames(key) {
    const place = PLACES[key];
    return [place.label, ...place.synonyms].map(normalize);
}

/**
 * Werte aus der Entity Resolution eines Slots. Dynamische Entitäten (eigene Spitznamen)
 * haben Vorrang vor dem statischen Modell.
 */
function resolvedSlotValues(slot) {
    const authorities = (slot && slot.resolutions && slot.resolutions.resolutionsPerAuthority) || [];
    const ordered = authorities.slice().sort((a, b) =>
        Number(b.authority.includes('.dynamic.')) - Number(a.authority.includes('.dynamic.')));
    for (const authority of ordered) {
        if (authority.status && authority.status.code === 'ER_SUCCESS_MATCH') {
            return authority.values.map((v) => v.value);
        }
    }
    return [];
}

/**
 * Liefert { key } für einen bekannten Ort, { unknown: text } für einen unbekannten
 * oder null, wenn der Slot leer ist.
 */
function resolvePlace(slot, profile) {
    if (!slot || !slot.value) {
        return null;
    }
    const match = resolvedSlotValues(slot).find((v) => PLACES[v.id]);
    if (match) {
        return { key: match.id };
    }
    const spoken = normalize(slot.value);
    const places = (profile && profile.places) || {};
    for (const key of Object.keys(places)) {
        if ((places[key].nicknames || []).includes(spoken)) {
            return { key };
        }
    }
    for (const key of Object.keys(PLACES)) {
        if (builtinNames(key).includes(spoken)) {
            return { key };
        }
    }
    return { unknown: slot.value };
}

/**
 * Wem gehört ein Spitzname schon? { builtin: key } für feste Namen, { user: key } für eigene.
 */
function nicknameOwner(nickname, profile) {
    for (const key of Object.keys(PLACES)) {
        if (builtinNames(key).includes(nickname)) {
            return { builtin: key };
        }
    }
    const places = (profile && profile.places) || {};
    for (const key of Object.keys(places)) {
        if ((places[key].nicknames || []).includes(nickname)) {
            return { user: key };
        }
    }
    return null;
}

// Dialog.UpdateDynamicEntities für die eigenen Spitznamen, oder null wenn es keine gibt
function nicknameEntitiesDirective(profile) {
    const places = (profile && profile.places) || {};
    const values = Object.keys(places)
        .filter((key) => PLACES[key] && (places[key].nicknames || []).length > 0)
        .map((key) => ({ id: key, name: { value: PLACES[key].label, synonyms: places[key].nicknames } }));
    if (values.length === 0) {
        return null;
    }
    return {
        type: 'Dialog.UpdateDynamicEntities',
        updateBehavior: 'REPLACE',
        types: [{ name: 'PLACE', values }]
    };
}

module.exports = { PLACES, normalize, resolvedSlotValues, resolvePlace, nicknameOwner, nicknameEntitiesDirective };
