/* *
 * Erzeugt lambda/stops.json und skill-package/interactionModels/custom/de-DE.json.
 *
 *   node scripts/build-model.js                  Modell aus vorhandener stops.json neu bauen
 *   node scripts/build-model.js --refresh-stops  Haltestellen neu von SWU + EFA-BW laden (ca. 2 Minuten)
 *
 * Haltestellen: alle Einträge der SWU-Haltestellenliste, deren ID EFA-BW bestätigt (mit Ortsname).
 * */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { PLACES } = require('../lambda/places');

const ROOT = path.join(__dirname, '..');
const STOPS_FILE = path.join(ROOT, 'lambda', 'stops.json');
const MODEL_FILE = path.join(ROOT, 'skill-package', 'interactionModels', 'custom', 'de-DE.json');
const INVOCATION_NAME = 'ulmer fahrplan';

const SWU_STOPS = 'https://api.swu.de/mobility/v1/stop/attributes/BaseData';
const EFA_STOPFINDER = 'https://www.efa-bw.de/mobidata-bw/XML_STOPFINDER_REQUEST';
// Kreise im SWU-Netz: Ulm, Landkreis Neu-Ulm, Alb-Donau-Kreis
const DISTRICT_PREFIXES = ['de:08421', 'de:09775', 'de:08425'];
const CONCURRENCY = 3;

function getJson(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { Accept: 'application/json' } }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    reject(new Error(`HTTP ${res.statusCode} für ${url}`));
                    return;
                }
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(new Error(`Ungültiges JSON von ${url}`));
                }
            });
        }).on('error', reject);
    });
}

async function efaStop(id) {
    const json = await getJson(`${EFA_STOPFINDER}?outputFormat=rapidJSON&type_sf=stop&name_sf=${encodeURIComponent(id)}`);
    return (json.locations || []).find((l) => l.type === 'stop' && l.id === id) || null;
}

async function mapLimit(items, limit, fn) {
    const results = [];
    let index = 0;
    async function worker() {
        while (index < items.length) {
            const i = index++;
            results[i] = await fn(items[i], i);
        }
    }
    await Promise.all(Array.from({ length: limit }, worker));
    return results;
}

async function refreshStops() {
    const basic = [].concat((await getJson(SWU_STOPS)).StopAttributes.StopData);
    const extended = [].concat((await getJson(`${SWU_STOPS}?ContentScope=extended`)).StopAttributes.StopData);
    const knownIds = {};
    for (const stop of extended) {
        const platform = [].concat(stop.StopPoints || [])[0];
        if (platform && String(platform.StopPointCode).startsWith('de:')) {
            knownIds[stop.StopNumber] = String(platform.StopPointCode).split(':').slice(0, 3).join(':');
        }
    }
    console.log(`SWU: ${basic.length} Haltestellen, ${Object.keys(knownIds).length} mit Steig-IDs. Prüfe bei EFA-BW …`);

    const stops = {};
    const skipped = [];
    await mapLimit(basic, CONCURRENCY, async (stop) => {
        const candidates = knownIds[stop.StopNumber]
            ? [knownIds[stop.StopNumber]]
            : DISTRICT_PREFIXES.map((prefix) => `${prefix}:${stop.StopNumber}`);
        for (const id of candidates) {
            const location = await efaStop(id);
            if (location) {
                const town = ((location.parent && location.parent.name) || '').replace(/\s*\(.*\)$/, '');
                stops[id] = { name: location.disassembledName || stop.StopName, town, swu: stop.StopName };
                return;
            }
        }
        skipped.push(`${stop.StopName} (${stop.StopNumber})`);
    });
    const sorted = {};
    for (const id of Object.keys(stops).sort()) {
        sorted[id] = stops[id];
    }
    fs.writeFileSync(STOPS_FILE, `${JSON.stringify(sorted, null, 1)}\n`);
    console.log(`stops.json: ${Object.keys(sorted).length} Haltestellen. Übersprungen (EFA-BW unbekannt): ${skipped.length}`);
    if (skipped.length) {
        console.log(`  ${skipped.sort().join(', ')}`);
    }
    return sorted;
}

// ---------- Haltestellen als Slot-Typ ----------

const ROMAN = { II: 'zwei', III: 'drei', IV: 'vier' };

function spokenVariant(text) {
    return text
        .replace(/[-/]+/g, ' ')
        .replace(/\bSt\.\s*/g, 'Sankt ')
        .replace(/Str\./g, 'Straße')
        .replace(/\b(II|III|IV)\b/g, (m) => ROMAN[m])
        .replace(/[().,]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Zusätzliche gesprochene Namen für einzelne Haltestellen
const ALIASES = {
    'de:08421:1008': ['Bahnhof', 'Hbf', 'Bahnhof Ulm']
};

function stopSynonyms(id, stop, valueName) {
    const names = new Set([stop.name, stop.swu, ...(ALIASES[id] || [])]);
    if (!stop.name.includes(stop.town)) {
        names.add(`${stop.name} ${stop.town}`);
        names.add(`${stop.town} ${stop.name}`);
    }
    // "Bahnhof Neu-Ulm" -> "Bahnhof", "Rathaus Ulm" -> "Rathaus": mehrdeutig gewollt, führt zur Rückfrage
    const escapedTown = stop.town.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const name of [stop.name, stop.swu]) {
        const withoutTown = name.replace(new RegExp(`(^|\\s)${escapedTown}(?=\\s|$)`), ' ').replace(/\s+/g, ' ').trim();
        if (withoutTown && withoutTown !== name) {
            names.add(withoutTown);
        }
    }
    for (const name of [...names]) {
        names.add(spokenVariant(name));
        if (/Universität/.test(name)) {
            names.add(spokenVariant(name.replace('Universität', 'Uni')));
        }
    }
    names.delete(valueName);
    return [...names].filter(Boolean).sort();
}

function stopType(stops) {
    const nameCount = {};
    for (const stop of Object.values(stops)) {
        nameCount[stop.name] = (nameCount[stop.name] || 0) + 1;
    }
    const values = Object.entries(stops).map(([id, stop]) => {
        const value = nameCount[stop.name] > 1 ? `${stop.name} ${stop.town}` : stop.name;
        return { id: id.replace(/:/g, '_'), name: { value, synonyms: stopSynonyms(id, stop, value) } };
    });
    return { name: 'STOP', values };
}

// ---------- Interaktionsmodell ----------

const PREPOSITIONS = ['zur', 'zum', 'in die', 'ins', 'nach', 'zu', 'zu den', 'zu meiner', 'zu meinem', 'zu meinen'];

// "{P}" wird zu "<Präposition> {place}" für alle Präpositionen
function expand(templates) {
    const result = new Set();
    for (const template of templates) {
        if (template.includes('{P}')) {
            for (const prep of PREPOSITIONS) {
                result.add(template.replace('{P}', `${prep} {place}`));
            }
        } else {
            result.add(template);
        }
    }
    return [...result];
}

const QUERY_SAMPLES = {
    NextDepartureIntent: expand([
        'wann kommt der nächste bus {P}', 'wann fährt der nächste bus {P}', 'wann geht der nächste bus {P}',
        'wann fährt die nächste straßenbahn {P}', 'wann kommt die nächste straßenbahn {P}',
        'wann fährt die nächste bahn {P}', 'wann kommt die nächste bahn {P}',
        'wann fährt die nächste tram {P}', 'wann kommt die nächste tram {P}',
        'wann fährt der nächste zug {P}', 'wann kommt der nächste zug {P}',
        'wann fährt ein bus {P}', 'wann kommt ein bus {P}',
        'nächster bus {P}', 'nächste straßenbahn {P}', 'nächste bahn {P}', 'nächster zug {P}', 'nächste verbindung {P}',
        'wann der nächste bus {P} fährt', 'wann der nächste bus {P} kommt', 'nach dem nächsten bus {P}',
        'wann fährt was {P}', 'der nächste bus {P}', '{P}',
        'wann kommt der nächste bus', 'wann fährt der nächste bus', 'wann fährt der nächste zug', 'wann kommt der nächste zug',
        'nächster bus', 'wann der nächste bus kommt'
    ]),
    LeaveTimeIntent: expand([
        'wann muss ich los {P}', 'wann muss ich {P} los', 'wann soll ich los {P}', 'wann soll ich {P} los',
        'wann muss ich losgehen {P}', 'wann muss ich {P} losgehen', 'wann gehe ich los {P}',
        'wann muss ich raus {P}', 'wann muss ich weg {P}', 'wann muss ich aus dem haus {P}',
        'wann ich los muss {P}', 'wann ich {P} los muss', 'wann ich losgehen muss {P}',
        'wie lange habe ich noch {P}',
        'wann muss ich los', 'wann ich los muss', 'wann muss ich aus dem haus', 'wann muss ich losgehen'
    ]),
    NextDeparturesIntent: expand([
        'wann fahren die nächsten busse {P}', 'wann kommen die nächsten busse {P}', 'die nächsten busse {P}',
        'wann fahren die nächsten straßenbahnen {P}', 'wann fahren die nächsten bahnen {P}',
        'die nächsten verbindungen {P}', 'nächste verbindungen {P}', 'welche verbindungen gibt es {P}',
        'welche busse fahren {P}', 'welche busse gehen {P}', 'nach den nächsten bussen {P}',
        'wann die nächsten busse {P} fahren', 'die nächsten abfahrten {P}', 'nächste abfahrten {P}',
        'nach den nächsten verbindungen {P}',
        'wann fahren die nächsten busse', 'die nächsten busse', 'die nächsten verbindungen'
    ]),
    RouteIntent: expand([
        'wie komme ich {P}', 'wie komm ich {P}', 'wie fahre ich {P}', 'wie fahr ich {P}',
        'wie ich {P} komme', 'wie komme ich am besten {P}', 'wie komme ich am schnellsten {P}',
        'welche verbindung {P}', 'wie ist die verbindung {P}', 'verbindung {P}',
        'welche linie fährt {P}', 'welcher bus fährt {P}', 'welche straßenbahn fährt {P}',
        'zeig mir den weg {P}', 'weg {P}', 'route {P}', 'nach der verbindung {P}',
        'wie komme ich dahin', 'wie komme ich hin'
    ])
};

const PLACE_SLOT_SAMPLES = ['{place}', ...PREPOSITIONS.map((p) => `${p} {place}`)];

function intents() {
    const placeSlot = { name: 'place', type: 'PLACE', samples: PLACE_SLOT_SAMPLES };
    const stopSlot = {
        name: 'stop',
        type: 'STOP',
        samples: [
            '{stop}', 'an der {stop}', 'am {stop}', 'bei der {stop}',
            'haltestelle {stop}', 'an der haltestelle {stop}', 'bei der haltestelle {stop}', 'die haltestelle {stop}'
        ]
    };
    return [
        { name: 'AMAZON.CancelIntent', samples: [] },
        { name: 'AMAZON.HelpIntent', samples: [] },
        { name: 'AMAZON.StopIntent', samples: [] },
        { name: 'AMAZON.NavigateHomeIntent', samples: [] },
        { name: 'AMAZON.FallbackIntent', samples: [] },
        { name: 'AMAZON.YesIntent', samples: [] },
        { name: 'AMAZON.NoIntent', samples: [] },
        ...Object.entries(QUERY_SAMPLES).map(([name, samples]) => ({ name, slots: [placeSlot], samples })),
        {
            name: 'SetHomeIntent',
            slots: [stopSlot],
            samples: [
                'mein zuhause ist {stop}', 'mein zuhause ist an der haltestelle {stop}',
                'mein zuhause ist bei der haltestelle {stop}', 'mein zuhause ist haltestelle {stop}',
                'zuhause ist {stop}', 'meine haltestelle ist {stop}', 'meine haltestelle ist haltestelle {stop}',
                'meine haltestelle zu hause ist {stop}', 'meine haltestelle zu hause ist haltestelle {stop}',
                'meine starthaltestelle ist {stop}', 'start ist {stop}',
                'ich wohne an der haltestelle {stop}', 'ich wohne bei der haltestelle {stop}',
                'ich wohne an der {stop}', 'ich wohne am {stop}',
                'ich wohne bei {stop}', 'ich wohne in {stop}', 'ich wohne {stop}',
                'setze mein zuhause auf {stop}', 'ändere mein zuhause auf {stop}', 'mein zuhause ändern',
                'ändere mein zuhause', 'ändere meine haltestelle', 'zuhause einrichten', 'ich bin umgezogen'
            ]
        },
        {
            name: 'SetWalkTimeIntent',
            slots: [{ name: 'minutes', type: 'AMAZON.NUMBER', samples: ['{minutes}', '{minutes} minuten', 'ungefähr {minutes} minuten', 'etwa {minutes} minuten'] }],
            samples: [
                'ich laufe {minutes} minuten zur haltestelle', 'ich laufe {minutes} minuten',
                'ich brauche {minutes} minuten zur haltestelle', 'ich brauche {minutes} minuten bis zur haltestelle',
                'ich brauche {minutes} minuten', 'mein fußweg ist {minutes} minuten',
                'mein fußweg dauert {minutes} minuten', 'setze den fußweg auf {minutes} minuten',
                'fußweg {minutes} minuten', '{minutes} minuten zu fuß', '{minutes} minuten',
                'etwa {minutes} minuten', 'ungefähr {minutes} minuten',
                'ändere meinen fußweg', 'fußweg ändern'
            ]
        },
        {
            name: 'SetPlaceIntent',
            slots: [placeSlot, stopSlot],
            samples: [
                'meine {place} ist {stop}', 'mein {place} ist {stop}', '{place} ist {stop}',
                'meine {place} ist haltestelle {stop}', 'mein {place} ist haltestelle {stop}', '{place} ist haltestelle {stop}',
                'meine {place} ist an der haltestelle {stop}', 'mein {place} ist an der haltestelle {stop}',
                '{place} ist an der haltestelle {stop}', 'meine {place} ist bei der haltestelle {stop}',
                'mein {place} ist bei der haltestelle {stop}', 'meine {place} liegt an der haltestelle {stop}',
                'mein {place} liegt an der haltestelle {stop}', 'meine {place} ist am {stop}', 'mein {place} ist am {stop}',
                'meine {place} ist an der {stop}', 'mein {place} ist an der {stop}',
                'meine {place} ist beim {stop}', 'mein {place} ist beim {stop}', '{place} ist beim {stop}',
                '{place} ist am {stop}', '{place} ist an der {stop}',
                'für {place} speichere {stop}', 'für {place} speichere die haltestelle {stop}',
                'für {place} nehme ich die haltestelle {stop}', 'für {place} nehme ich {stop}',
                'für {place} nimm {stop}', 'für {place} die haltestelle {stop}',
                'speichere für {place} {stop}', 'speichere für {place} die haltestelle {stop}',
                'speichere {place} als {stop}', 'speichere {place} unter {stop}', 'speichere {place} auf {stop}',
                'speichere {place} mit der haltestelle {stop}', 'setze {place} auf {stop}',
                'ändere {place} auf {stop}', 'speichere {place}', 'ändere {place}', 'füge {place} hinzu',
                'ort speichern', 'neuen ort speichern', 'speichere einen ort', 'ich möchte einen ort speichern'
            ]
        },
        {
            name: 'DeletePlaceIntent',
            slots: [placeSlot],
            samples: [
                'lösche {place}', 'lösch {place}', 'lösche den ort {place}', '{place} löschen',
                'entferne {place}', 'entferne den ort {place}', '{place} entfernen', 'vergiss {place}', 'einen ort löschen'
            ]
        },
        {
            name: 'ListPlacesIntent',
            samples: [
                'welche orte kennst du', 'welche orte habe ich gespeichert', 'was hast du gespeichert',
                'was ist alles gespeichert', 'meine orte', 'zeig mir meine orte', 'liste meine orte auf',
                'meine einstellungen', 'wo wohne ich', 'was ist mein zuhause', 'sag mir meine orte',
                'wie lang ist mein fußweg', 'wie lange laufe ich zur haltestelle'
            ]
        },
        {
            name: 'AddNicknameIntent',
            slots: [{ name: 'nickname', type: 'NICKNAME', samples: ['{nickname}', 'nenne es {nickname}', 'spitzname {nickname}', 'der spitzname ist {nickname}'] }, placeSlot],
            samples: [
                '{nickname} heißt auch {place}', '{nickname} bedeutet {place}', '{nickname} ist auch {place}',
                'nenne {place} auch {nickname}', 'nenn {place} auch {nickname}',
                'füge den spitznamen {nickname} zu {place} hinzu', 'füge {nickname} zu {place} hinzu',
                'spitzname {nickname} für {place}', 'neuer spitzname für {place}', 'spitznamen hinzufügen'
            ]
        },
        {
            name: 'DeleteProfileIntent',
            samples: ['lösche alle meine daten', 'lösche meine daten', 'alle daten löschen', 'setze alles zurück', 'vergiss alles']
        },
        {
            name: 'ReopenIntent',
            samples: ['öffne ulmer fahrplan', 'starte ulmer fahrplan', 'ulmer fahrplan']
        }
    ];
}

// Beispielwerte für eigene Spitznamen; Alexa akzeptiert auch andere Wörter
const NICKNAME_SAMPLES = [
    'werkstatt', 'labor', 'kita', 'chor', 'probe', 'bibliothek', 'kanzlei', 'klinik', 'studio', 'atelier', 'lager', 'halle',
    'kletterhalle', 'boulderhalle', 'schwimmbad', 'hallenbad', 'stadion', 'tennisplatz', 'sportplatz', 'fußballplatz',
    'campus', 'mensa', 'hörsaal', 'institut', 'bäcker', 'metzger', 'apotheke', 'drogerie', 'markt', 'laden', 'kiosk',
    'praxis', 'zahnarzt', 'physio', 'krankenhaus', 'club', 'kneipe', 'bar', 'cafe', 'restaurant', 'kino', 'theater', 'museum',
    'treff', 'zentrum', 'rathaus', 'bahnhof', 'park', 'garten', 'kirche', 'verein'
];

function placeType() {
    return {
        name: 'PLACE',
        values: Object.entries(PLACES).map(([id, p]) => ({ id, name: { value: p.label, synonyms: p.synonyms } }))
    };
}

// Dialogmodell, damit der Code per Dialog.ElicitSlot nachfragen kann (Delegation bleibt beim Skill)
function dialog(allIntents) {
    const prompts = [];
    const dialogIntents = allIntents.filter((i) => i.slots && i.slots.length).map((intent) => ({
        name: intent.name,
        confirmationRequired: false,
        prompts: {},
        slots: intent.slots.map((s) => {
            const id = `Elicit.Intent-${intent.name}.IntentSlot-${s.name}`;
            prompts.push({ id, variations: [{ type: 'PlainText', value: s.name === 'place' ? 'Wohin möchtest du?' : 'Wie bitte?' }] });
            return { name: s.name, type: s.type, confirmationRequired: false, elicitationRequired: true, prompts: { elicitation: id } };
        })
    }));
    return { dialog: { intents: dialogIntents, delegationStrategy: 'SKILL_RESPONSE' }, prompts };
}

function buildModel(stops) {
    const allIntents = intents();
    const { dialog: dialogModel, prompts } = dialog(allIntents);
    return {
        interactionModel: {
            languageModel: {
                invocationName: INVOCATION_NAME,
                intents: allIntents,
                types: [
                    placeType(),
                    stopType(stops),
                    { name: 'NICKNAME', values: NICKNAME_SAMPLES.map((v) => ({ name: { value: v } })) }
                ]
            },
            dialog: dialogModel,
            prompts
        }
    };
}

(async () => {
    const stops = process.argv.includes('--refresh-stops') || !fs.existsSync(STOPS_FILE)
        ? await refreshStops()
        : JSON.parse(fs.readFileSync(STOPS_FILE, 'utf8'));
    const model = buildModel(stops);
    fs.writeFileSync(MODEL_FILE, `${JSON.stringify(model, null, 2)}\n`);
    const sampleCount = model.interactionModel.languageModel.intents.reduce((n, i) => n + i.samples.length, 0);
    console.log(`de-DE.json: ${model.interactionModel.languageModel.intents.length} Intents, ${sampleCount} Beispielsätze, `
        + `${Object.keys(stops).length} Haltestellen.`);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
