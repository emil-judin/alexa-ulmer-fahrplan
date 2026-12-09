/* *
 * Lokale Tests für den Spatzenbus: ruft den Skill mit nachgebauten Request-Envelopes auf.
 *
 *   cd lambda && npm install          (einmalig)
 *   node test/local-test.js           (aus dem Projektordner; alle Tests)
 *   node test/local-test.js --offline (ohne Live-Abfragen bei EFA-BW)
 *
 * Debug-Modus: Statt DynamoDB wird ein In-Memory-Speicher mit fertigem Testprofil verwendet,
 * so dass keine Einrichtung per Sprache nötig ist.
 *   1. Live gegen EFA-BW mit dem Testprofil
 *   2. Simulierte EFA-Antworten (feste Uhrzeit) und Fehlerfälle
 *   3. Dialoge: Einrichtung, Spitznamen, Rückfragen, Löschen
 * Exit-Code 1, wenn ein Test fehlschlägt.
 * */
const https = require('https');
const { EventEmitter } = require('events');
const { createSkill } = require('../lambda/index.js');
const { MemoryStore } = require('../lambda/store.js');

const USER_ID = 'amzn1.ask.account.local-test';
const SKILL_ID = 'amzn1.ask.skill.local-test';

const TEST_PROFILE = {
    version: 1,
    home: { stopId: 'de:08421:1058', name: 'Ostplatz', town: 'Ulm', walkMinutes: 4 },
    places: {
        stadt: { stopId: 'de:08421:1002', name: 'Rathaus Ulm', town: 'Ulm', nicknames: [] },
        uni: { stopId: 'de:08421:1240', name: 'Universität Süd', town: 'Ulm', nicknames: ['campus'] },
        arbeit: { stopId: 'de:09775:1743', name: 'Hochschule Neu-Ulm', town: 'Neu-Ulm', nicknames: [] }
    }
};

// ---------- Request-Envelopes ----------

function envelope(request, sessionAttributes, isNew) {
    const application = { applicationId: SKILL_ID };
    const user = { userId: USER_ID };
    return {
        version: '1.0',
        session: { new: isNew, sessionId: 'amzn1.echo-api.session.local-test', application, user, attributes: sessionAttributes },
        context: {
            System: {
                application, user,
                device: { deviceId: 'local-test-device', supportedInterfaces: {} },
                apiEndpoint: 'https://api.eu.amazonalexa.com'
            }
        },
        request: { requestId: `amzn1.echo-api.request.${Date.now()}`, timestamp: new Date().toISOString(), locale: 'de-DE', ...request }
    };
}

function resolutions(type, ids) {
    const authority = `amzn1.er-authority.echo-sdk.${SKILL_ID}.${type}`;
    return {
        resolutionsPerAuthority: [ids && ids.length
            ? { authority, status: { code: 'ER_SUCCESS_MATCH' }, values: ids.map((id) => ({ value: { name: id, id } })) }
            : { authority, status: { code: 'ER_SUCCESS_NO_MATCH' } }]
    };
}

// place('arbeit') = erkannter Ort, place('werkstatt', null) = unbekanntes Wort
function place(value, id = value) {
    return { name: 'place', value, confirmationStatus: 'NONE', resolutions: resolutions('PLACE', id ? [id] : []) };
}

function stop(value, ...stopIds) {
    return { name: 'stop', value, confirmationStatus: 'NONE', resolutions: resolutions('STOP', stopIds.map((s) => s.replace(/:/g, '_'))) };
}

function plain(name, value) {
    return { name, value, confirmationStatus: 'NONE' };
}

function intent(name, ...slots) {
    const slotMap = {};
    for (const s of slots) {
        slotMap[s.name] = s;
    }
    return { type: 'IntentRequest', dialogState: 'STARTED', intent: { name, confirmationStatus: 'NONE', slots: slotMap } };
}

const LAUNCH = { type: 'LaunchRequest' };

// Eine Sitzung: trägt Session-Attribute von Antwort zu Anfrage weiter
class Conversation {
    constructor(skill) {
        this.skill = skill;
        this.attributes = {};
        this.isNew = true;
    }

    async send(request) {
        const response = await this.skill.invoke(envelope(request, this.attributes, this.isNew), {});
        this.isNew = false;
        this.attributes = response.sessionAttributes || {};
        return response;
    }
}

// ---------- Prüfungen ----------

let passed = 0;
const failures = [];

function text(res) {
    const speech = res.response.outputSpeech;
    return speech
        ? speech.ssml.replace(/^<speak>|<\/speak>$/g, '').replace(/ *<break[^>]*\/> */g, ' ').replace(/&amp;/g, '&').trim()
        : '';
}

function directive(res, type) {
    return (res.response.directives || []).find((d) => d.type === type);
}

async function step(label, conversation, request, checks) {
    let res;
    const problems = [];
    try {
        res = await conversation.send(request);
        const said = text(res);
        if (/undefined|NaN|\bnull\b(?! Minuten)|\[object/.test(said)) {
            problems.push('Antwort enthält undefined/NaN/null');
        }
        const dialogDirectives = (res.response.directives || []).filter((d) => d.type && d.type.startsWith('Dialog.'));
        if (dialogDirectives.length > 1) {
            problems.push(`Mehrere Dialog-Direktiven in einer Antwort: ${dialogDirectives.map((d) => d.type).join(', ')}`);
        }
        const elicitDir = directive(res, 'Dialog.ElicitSlot');
        if (elicitDir && (request.type !== 'IntentRequest' || elicitDir.updatedIntent.name !== request.intent.name)) {
            problems.push(`Dialog.ElicitSlot darf nicht von ${request.type === 'IntentRequest' ? request.intent.name : request.type} auf ${elicitDir.updatedIntent.name} wechseln`);
        }
        if (checks.text instanceof RegExp && !checks.text.test(said)) {
            problems.push(`erwartet Muster ${checks.text}`);
        }
        if (typeof checks.text === 'string' && said !== checks.text) {
            problems.push(`erwartet: "${checks.text}"`);
        }
        if (checks.elicit) {
            const d = directive(res, 'Dialog.ElicitSlot');
            const [intentName, slotName] = checks.elicit.split('.');
            if (!d || d.slotToElicit !== slotName || d.updatedIntent.name !== intentName) {
                problems.push(`erwartet Rückfrage nach ${checks.elicit}`);
            }
        }
        if (checks.end !== undefined && Boolean(res.response.shouldEndSession) !== checks.end) {
            problems.push(`shouldEndSession sollte ${checks.end} sein`);
        }
        if (checks.extra) {
            const extra = checks.extra(res);
            if (extra) {
                problems.push(extra);
            }
        }
    } catch (error) {
        problems.push(`Ausnahme: ${error.stack}`);
    }
    const ok = problems.length === 0;
    if (ok) {
        passed += 1;
    } else {
        failures.push(label);
    }
    console.log(`${ok ? '✔' : '✘'} ${label}`);
    if (res) {
        console.log(`    Alexa: ${text(res) || '(keine Ausgabe)'}`);
    }
    for (const p of problems) {
        console.log(`    FEHLER: ${p}`);
    }
    return res;
}

function check(label, condition, detail) {
    if (condition) {
        passed += 1;
        console.log(`✔ ${label}`);
    } else {
        failures.push(label);
        console.log(`✘ ${label}${detail ? `\n    FEHLER: ${detail}` : ''}`);
    }
}

// ---------- EFA-Simulation ----------

function mockHttps(route) {
    const original = https.get;
    https.get = (url, options, callback) => {
        const req = new EventEmitter();
        req.setTimeout = () => req;
        req.destroy = (e) => req.emit('error', e);
        process.nextTick(() => {
            const answer = route(String(url));
            if (answer.networkError) {
                req.emit('error', new Error(answer.networkError));
                return;
            }
            const res = new EventEmitter();
            res.statusCode = answer.statusCode || 200;
            res.setEncoding = () => {};
            callback(res);
            res.emit('data', typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
            res.emit('end');
        });
        return req;
    };
    return () => { https.get = original; };
}

function ride({ line, mode = 5, direction, fromId, from, platform, dep, depEst, to, arr }) {
    return {
        duration: (new Date(arr) - new Date(depEst || dep)) / 1000,
        origin: {
            name: `Ulm ${from}`, type: 'platform', id: `${fromId}:0:${platform}`,
            parent: { id: fromId, disassembledName: from },
            departureTimePlanned: dep, departureTimeEstimated: depEst || dep,
            properties: { platform }
        },
        destination: { name: `Ulm ${to}`, parent: { disassembledName: to }, arrivalTimePlanned: arr, arrivalTimeEstimated: arr },
        transportation: { disassembledName: line, product: { class: mode }, destination: { name: direction } }
    };
}

function walk({ from, to, dep, arr }) {
    return {
        duration: (new Date(arr) - new Date(dep)) / 1000,
        origin: { name: from, type: 'stop', id: 'x', disassembledName: from, departureTimePlanned: dep },
        destination: { name: to, disassembledName: to, arrivalTimePlanned: arr },
        transportation: { product: { class: 100 } }
    };
}

// Jetzt = 07:35 Uhr Berlin (06:35 UTC), Fußweg 4 Minuten
const FIXED_NOW = new Date('2026-11-04T06:35:00Z');
const OSTPLATZ = 'de:08421:1058';
const TRIP_FIXTURE = {
    journeys: [
        // fährt vor "jetzt + Fußweg" ab -> wird aussortiert
        { legs: [ride({ line: '4', direction: 'Wiblingen', fromId: OSTPLATZ, from: 'Ostplatz', platform: 'A', dep: '2026-11-04T06:30:00Z', to: 'Universität Süd', arr: '2026-11-04T06:59:00Z' })] },
        // erste Fahrt Bus 4 mit 2 Minuten Verspätung, Umstieg in die Straßenbahn 2
        {
            legs: [
                ride({ line: '4', direction: 'Wiblingen', fromId: OSTPLATZ, from: 'Ostplatz', platform: 'A', dep: '2026-11-04T06:45:00Z', depEst: '2026-11-04T06:47:00Z', to: 'Ehinger Tor', arr: '2026-11-04T06:58:00Z' }),
                ride({ line: '2', mode: 4, direction: 'Science Park II', fromId: 'de:08421:1350', from: 'Ehinger Tor', platform: 'C', dep: '2026-11-04T07:02:00Z', to: 'Universität Süd', arr: '2026-11-04T07:14:00Z' })
            ]
        },
        // gleicher erster Bus, aber zwei Umstiege und Fußweg -> Duplikat, wird aussortiert
        {
            legs: [
                ride({ line: '4', direction: 'Wiblingen', fromId: OSTPLATZ, from: 'Ostplatz', platform: 'A', dep: '2026-11-04T06:45:00Z', depEst: '2026-11-04T06:47:00Z', to: 'Willy-Brandt-Platz', arr: '2026-11-04T06:50:00Z' }),
                walk({ from: 'Willy-Brandt-Platz', to: 'Willy-Brandt-Platz', dep: '2026-11-04T06:50:00Z', arr: '2026-11-04T06:52:00Z' }),
                ride({ line: '1', mode: 4, direction: 'Söflingen', fromId: 'de:08421:1050', from: 'Willy-Brandt-Platz', platform: 'A', dep: '2026-11-04T06:55:00Z', to: 'Theater', arr: '2026-11-04T06:59:00Z' }),
                ride({ line: '2', mode: 4, direction: 'Science Park II', fromId: 'de:08421:1010', from: 'Theater', platform: 'B', dep: '2026-11-04T07:04:00Z', to: 'Universität Süd', arr: '2026-11-04T07:14:00Z' })
            ]
        },
        // Linie 15 direkt, fährt an Steig B ab
        { legs: [ride({ line: '15', direction: 'Science Park III', fromId: OSTPLATZ, from: 'Ostplatz', platform: 'B', dep: '2026-11-04T06:55:00Z', to: 'Universität Süd', arr: '2026-11-04T07:20:00Z' })] }
    ]
};

function fixedSkill(profile, now = FIXED_NOW) {
    const store = new MemoryStore(profile ? { [USER_ID]: profile } : {});
    return { store, skill: createSkill({ store, now: () => now }) };
}

// ---------- 1. Live ----------

async function efaKnowsStop(id) {
    return new Promise((resolve) => {
        https.get(`https://www.efa-bw.de/mobidata-bw/XML_STOPFINDER_REQUEST?outputFormat=rapidJSON&type_sf=stop&name_sf=${encodeURIComponent(id)}`, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                try {
                    resolve((JSON.parse(data).locations || []).some((l) => l.id === id));
                } catch (e) {
                    resolve(false);
                }
            });
        }).on('error', () => resolve(false));
    });
}

async function liveTests() {
    console.log('\n=== 1. Live gegen EFA-BW (Testprofil: Ostplatz, 4 Minuten Fußweg) ===');
    for (const [label, stopId] of [['Zuhause', TEST_PROFILE.home.stopId], ...Object.entries(TEST_PROFILE.places).map(([k, p]) => [k, p.stopId])]) {
        check(`Health-Check: EFA-BW kennt ${label} (${stopId})`, await efaKnowsStop(stopId));
    }
    const skill = createSkill({ store: new MemoryStore({ [USER_ID]: TEST_PROFILE }), now: () => new Date() });
    const line = '(Linie \\S+)';
    await step('Nächster Bus in die Stadt', new Conversation(skill), intent('NextDepartureIntent', place('stadt')), {
        text: new RegExp(`^(Der nächste Bus|Die nächste Straßenbahn) in die Stadt, ${line}, fährt (jetzt gleich|in .+), um \\d\\d:\\d\\d Uhr`), end: true
    });
    await step('Wann muss ich los zur Arbeit (Neu-Ulm)', new Conversation(skill), intent('LeaveTimeIntent', place('arbeit')), {
        text: /^Du musst (jetzt sofort|in einer Minute|in \d+ Minuten|um \d\d:\d\d Uhr) los zur Arbeit\. Die Linie \S+ fährt um \d\d:\d\d Uhr/, end: true
    });
    await step('Nächste Verbindungen zur Uni', new Conversation(skill), intent('NextDeparturesIntent', place('uni')), {
        text: /^(Die nächsten Verbindungen zur Uni|Ich habe nur eine Verbindung zur Uni gefunden): Linie/, end: true
    });
    await step('Wie komme ich zum Campus (eigener Spitzname)', new Conversation(skill), intent('RouteIntent', place('campus', null)), {
        text: /^Geh (jetzt sofort|in \d+ Minuten|um \d\d:\d\d Uhr) los\. (?:Lauf .+ )?Nimm um \d\d:\d\d Uhr .+ Du bist um \d\d:\d\d Uhr an der Haltestelle Universität Süd\. Die Fahrt dauert/, end: true
    });
}

// ---------- 2. Simuliert ----------

async function simulatedTests() {
    console.log('\n=== 2. Simulierte EFA-Antworten (jetzt = 07:35 Uhr) ===');
    let restore = mockHttps(() => ({ body: TRIP_FIXTURE }));
    try {
        const { skill } = fixedSkill(TEST_PROFILE);
        await step('Kurzantwort mit Verspätung und Umstieg', new Conversation(skill), intent('NextDepartureIntent', place('uni')), {
            text: 'Der nächste Bus zur Uni, Linie 4, fährt in 12 Minuten, um 07:47 Uhr, 2 Minuten verspätet, mit einem Umstieg.', end: true
        });
        await step('Wann muss ich los (Fußweg abgezogen)', new Conversation(skill), intent('LeaveTimeIntent', place('uni')), {
            text: 'Du musst in 8 Minuten los zur Uni. Die Linie 4 fährt um 07:47 Uhr, 2 Minuten verspätet, mit einem Umstieg.', end: true
        });
        await step('Nächste Verbindungen (verpasste und doppelte aussortiert)', new Conversation(skill), intent('NextDeparturesIntent', place('uni')), {
            text: 'Die nächsten Verbindungen zur Uni: Linie 4 um 07:47 Uhr, in 12 Minuten, 2 Minuten verspätet, mit einem Umstieg; '
                + 'und Linie 15 um 07:55 Uhr, in 20 Minuten.',
            end: true
        });
        await step('Ganze Verbindung', new Conversation(skill), intent('RouteIntent', place('uni')), {
            text: 'Geh in 8 Minuten los. Nimm um 07:47 Uhr den Bus Linie 4 Richtung Wiblingen, Steig A, 2 Minuten verspätet, bis Ehinger Tor. '
                + 'Dort steigst du um in die Straßenbahn Linie 2 Richtung Science Park II, ab 08:02 Uhr, Steig C, bis Universität Süd. '
                + 'Du bist um 08:14 Uhr an der Haltestelle Universität Süd. Die Fahrt dauert 27 Minuten.',
            end: true
        });
        const { skill: nightSkill } = fixedSkill(TEST_PROFILE, new Date('2026-11-04T03:10:00Z'));
        await step('Lange Wartezeit (>= 60 Min): Nächster Bus in Stunden und Minuten', new Conversation(nightSkill), intent('NextDepartureIntent', place('uni')), {
            text: 'Der nächste Bus zur Uni, Linie 4, fährt in 3 Stunden und 20 Minuten, um 07:30 Uhr.', end: true
        });
        await step('Lange Wartezeit (>= 60 Min): Wann muss ich los als Uhrzeit', new Conversation(nightSkill), intent('LeaveTimeIntent', place('uni')), {
            text: 'Du musst um 07:26 Uhr los zur Uni. Die Linie 4 fährt um 07:30 Uhr.', end: true
        });
        await step('Lange Wartezeit (>= 60 Min): Route beginnt mit Uhrzeit', new Conversation(nightSkill), intent('RouteIntent', place('uni')), {
            text: /^Geh um 07:26 Uhr los\. Nimm um 07:30 Uhr den Bus Linie 4/, end: true
        });
        const { skill: oneHourSkill } = fixedSkill(TEST_PROFILE, new Date('2026-11-04T05:30:00Z'));
        await step('Exakt 60 Minuten: "in einer Stunde"', new Conversation(oneHourSkill), intent('NextDepartureIntent', place('uni')), {
            text: 'Der nächste Bus zur Uni, Linie 4, fährt in einer Stunde, um 07:30 Uhr.', end: true
        });
    } finally {
        restore();
    }

    let calls = 0;
    restore = mockHttps(() => (++calls === 1 ? { networkError: 'socket hang up' } : { body: TRIP_FIXTURE }));
    try {
        const { skill } = fixedSkill(TEST_PROFILE);
        await step('Verbindungsabbruch wird einmal wiederholt', new Conversation(skill), intent('NextDepartureIntent', place('uni')), {
            text: /^Der nächste Bus zur Uni, Linie 4/, extra: () => (calls === 2 ? null : `${calls} Anfragen statt 2`)
        });
    } finally {
        restore();
    }

    const errorCases = [
        ['HTTP 503', { statusCode: 503, body: 'Service Unavailable' }, 'Der externe Fahrplandienst ist gerade nicht erreichbar. Bitte versuch es in einem Moment noch einmal.'],
        ['Netzwerkfehler', { networkError: 'getaddrinfo ENOTFOUND www.efa-bw.de' }, 'Der externe Fahrplandienst ist gerade nicht erreichbar. Bitte versuch es in einem Moment noch einmal.'],
        ['Kaputtes JSON', { body: '<html>' }, 'Der externe Fahrplandienst ist gerade nicht erreichbar. Bitte versuch es in einem Moment noch einmal.'],
        ['Keine Verbindung', { body: { systemMessages: [{ type: 'error', code: -4000 }] } }, 'Ich habe gerade keine Verbindung zur Uni gefunden.']
    ];
    for (const [label, answer, expected] of errorCases) {
        restore = mockHttps(() => answer);
        try {
            const { skill } = fixedSkill(TEST_PROFILE);
            await step(`Fehlerfall: ${label}`, new Conversation(skill), intent('NextDepartureIntent', place('uni')), { text: expected, end: true });
        } finally {
            restore();
        }
    }
}

// ---------- 3. Dialoge ----------

async function dialogTests() {
    console.log('\n=== 3. Dialoge (leeres Profil, Erreichbarkeit simuliert) ===');
    const restore = mockHttps(() => ({ body: TRIP_FIXTURE }));
    try {
        const { store, skill } = fixedSkill(null);
        let c = new Conversation(skill);
        await step('Erster Start fragt nach Zuhause (ohne ElicitSlot)', c, LAUNCH, {
            text: /^Willkommen beim Ulmer Fahrplan für Bus und Bahn.*Schritt eins:.*ich wohne an der Haltestelle Ostplatz\.$/, end: false
        });
        await step('Fallback in Schritt 1 bleibt bei Zuhause-Hinweis', c, intent('AMAZON.FallbackIntent'), {
            text: 'Das habe ich leider nicht verstanden. Sag zum Beispiel: ich wohne an der Haltestelle Ostplatz.', end: false
        });
        await step('Mehrdeutig: "Rathaus"', c, intent('SetHomeIntent', stop('rathaus', 'de:08421:1002', 'de:09775:1710')), {
            text: 'Meinst du Rathaus Ulm oder Neu-Ulm Rathaus?', elicit: 'SetHomeIntent.stop'
        });
        await step('Genauer Name löst Mehrdeutigkeit auf: "Rathaus Ulm"', c,
            intent('SetHomeIntent', stop('rathaus ulm', 'de:08421:1002', 'de:09775:1710', 'de:08421:1133', 'de:08421:1163')), {
                text: 'Ich speichere Rathaus Ulm als deine Haltestelle zu Hause. Richtig?', end: false
            });
        await step('Römische Ziffer löst Mehrdeutigkeit auf: "Science Park zwei"', c,
            intent('SetHomeIntent', stop('science park zwei', 'de:08421:1250', 'de:08421:1249')), {
                text: 'Ich speichere Science Park II in Ulm als deine Haltestelle zu Hause. Richtig?', end: false
            });
        await step('Unbekannte Haltestelle (ohne doppeltes "Haltestelle")', c, intent('SetHomeIntent', stop('Haltestelle uni süd dortmund')), {
            text: 'Die Haltestelle uni süd dortmund kenne ich nicht. Ich kenne nur Haltestellen in Ulm und Neu-Ulm. An welcher Haltestelle wohnst du?', elicit: 'SetHomeIntent.stop'
        });
        await step('Eindeutig mit "Haltestelle": Ostplatz -> Bestätigung mit Ort', c, intent('SetHomeIntent', plain('stop', 'Haltestelle Ostplatz')), {
            text: 'Ich speichere Ostplatz in Ulm als deine Haltestelle zu Hause. Richtig?', end: false
        });
        await step('Ja -> fragt nach Fußweg (ohne ElicitSlot)', c, intent('AMAZON.YesIntent'), {
            text: /^Gespeichert\. Schritt zwei: Wie viele Minuten.*ich laufe vier Minuten\.$/, end: false
        });
        await step('Fallback in Schritt 2 bleibt bei Fußweg-Hinweis', c, intent('AMAZON.FallbackIntent'), {
            text: 'Das habe ich leider nicht verstanden. Sag zum Beispiel: ich laufe vier Minuten.', end: false
        });
        await step('Ungültiger Fußweg', c, intent('SetWalkTimeIntent', plain('minutes', '99')), { text: /^Bitte sag eine Zahl zwischen 0 und 60/, elicit: 'SetWalkTimeIntent.minutes' });
        await step('Fußweg 0 funktioniert weiterhin', c, intent('SetWalkTimeIntent', plain('minutes', '0')), {
            text: /^Gespeichert: 0 Minuten Fußweg\. Letzter Schritt:.*meine Arbeit ist an der Haltestelle Rathaus Ulm\.$/, end: false
        });
        await step('Fußweg 4 -> direkt zu Schritt 3 (erstes Ziel)', c, intent('SetWalkTimeIntent', plain('minutes', '4')), {
            text: /^Gespeichert: 4 Minuten Fußweg\. Letzter Schritt:.*meine Arbeit ist an der Haltestelle Rathaus Ulm\.$/, end: false
        });
        await step('Fallback in Schritt 3 bleibt bei Ziel-Hinweis', c, intent('AMAZON.FallbackIntent'), {
            text: 'Das habe ich leider nicht verstanden. Sag zum Beispiel: meine Arbeit ist an der Haltestelle Rathaus Ulm.', end: false
        });
        await step('Versehentliches SetHome in Schritt 3 -> Nein bleibt offen für Schritt 3', c, intent('SetHomeIntent', stop('rathaus ulm', 'de:08421:1002')), {
            text: 'Ich speichere Rathaus Ulm als deine Haltestelle zu Hause. Richtig?', end: false
        });
        await step('Nein bei SetHome in Schritt 3 -> Sitzung bleibt offen für erstes Ziel', c, intent('AMAZON.NoIntent'), {
            text: /^Okay, deine Haltestelle zu Hause bleibt Ostplatz in Ulm\. Speicher jetzt dein erstes Ziel.*meine Arbeit ist an der Haltestelle Rathaus Ulm\.$/, end: false
        });
        await step('Arbeit ohne Haltestelle -> fragt nach Haltestelle', c, intent('SetPlaceIntent', place('arbeit')), {
            text: 'Welche Haltestelle soll ich für Arbeit speichern?', elicit: 'SetPlaceIntent.stop',
            extra: (r) => (directive(r, 'Dialog.ElicitSlot').updatedIntent.slots.place.value === 'Arbeit' ? null : 'Ort geht verloren')
        });
        await step('Haltestelle aus Rückfrage (Ort nur als Text)', c, intent('SetPlaceIntent', plain('place', 'Arbeit'), stop('hochschule neu ulm', 'de:09775:1743')), {
            text: 'Ich speichere die Haltestelle Hochschule Neu-Ulm für Arbeit. Richtig?', end: false
        });
        await step('Ja -> gespeichert, noch einen?', c, intent('AMAZON.YesIntent'), {
            text: 'Gespeichert: Für Arbeit nehme ich die Haltestelle Hochschule Neu-Ulm. Möchtest du noch einen Ort speichern?', end: false
        });
        await step('Nein -> Startklar-Zusammenfassung (Sitzung bleibt offen)', c, intent('AMAZON.NoIntent'), {
            text: 'Alles klar, du bist startklar! Frag mich ab jetzt zum Beispiel: wann muss ich los zur Arbeit, wann fährt der nächste Bus, oder: wie komme ich zur Arbeit.', end: false
        });
        const saved = store.data[USER_ID];
        check('Profil gespeichert', saved && saved.home.stopId === 'de:08421:1058' && saved.home.walkMinutes === 4
            && saved.places.arbeit.stopId === 'de:09775:1743', JSON.stringify(saved));

        c = new Conversation(skill);
        await step('Spitzname hinzufügen (hält Sitzung offen)', c, intent('AddNicknameIntent', plain('nickname', 'Werkstatt'), place('arbeit')), {
            text: 'Okay, ab jetzt verstehe ich werkstatt als Arbeit. Frag mich zum Beispiel: wann muss ich los zur Arbeit?', end: false
        });
        await step('ReopenIntent in offener Sitzung startet sauber neu', c, intent('ReopenIntent'), {
            text: 'Wohin möchtest du? Frag zum Beispiel: wann muss ich los zur Arbeit.', end: false
        });
        await step('Fester Name als Spitzname abgelehnt', new Conversation(skill), intent('AddNicknameIntent', plain('nickname', 'büro'), place('arbeit')), {
            text: 'büro verstehe ich schon als Arbeit.'
        });
        await step('Start sendet Spitznamen als dynamische Entitäten (ohne ElicitSlot)', new Conversation(skill), LAUNCH, {
            text: /^Wohin möchtest du\? Frag zum Beispiel: wann muss ich los zur Arbeit\.$/,
            end: false,
            extra: (r) => {
                const d = directive(r, 'Dialog.UpdateDynamicEntities');
                return d && d.types[0].values[0].name.synonyms.includes('werkstatt') ? null : 'Dialog.UpdateDynamicEntities fehlt';
            }
        });
        await step('Frage mit Spitzname (ohne Entity-Match)', new Conversation(skill), intent('LeaveTimeIntent', place('werkstatt', null)), {
            text: /^Du musst in 8 Minuten los zur Arbeit\./
        });
        await step('Frage ohne Ort -> "Wohin möchtest du?"', new Conversation(skill), intent('NextDepartureIntent'), {
            text: 'Wohin möchtest du?', elicit: 'NextDepartureIntent.place'
        });
        await step('Unbekannter Ort (Einzahl)', new Conversation(skill), intent('NextDepartureIntent', place('kino', null)), {
            text: 'kino kenne ich nicht. Gespeichert ist Arbeit. Wohin möchtest du?', elicit: 'NextDepartureIntent.place'
        });
        await step('Ort nicht gespeichert', new Conversation(skill), intent('RouteIntent', place('stadt')), {
            text: 'Stadt hast du noch nicht gespeichert. Sag zum Beispiel: speichere für Stadt die Haltestelle Rathaus Ulm.', end: false
        });
        await step('Welche Orte kennst du (hält Sitzung offen)', new Conversation(skill), intent('ListPlacesIntent'), {
            text: 'Dein Zuhause ist Ostplatz in Ulm, mit 4 Minuten Fußweg. Deine Orte: Arbeit: Hochschule Neu-Ulm, auch genannt werkstatt. Möchtest du eine Verbindung abfragen oder etwas ändern?', end: false
        });

        c = new Conversation(skill);
        await step('Ort = Zuhause -> Warnung', c, intent('SetPlaceIntent', place('uni'), stop('ostplatz', 'de:08421:1058')), {
            text: 'Ich speichere die Haltestelle Ostplatz in Ulm für Uni. Achtung: Das ist deine Haltestelle zu Hause. Trotzdem speichern?'
        });
        await step('Anderer Intent verwirft die Rückfrage', c, intent('AMAZON.HelpIntent'), { text: /^Frag mich zum Beispiel/, end: false });
        await step('Ja ohne offene Rückfrage', c, intent('AMAZON.YesIntent'), { text: /^Worauf bezieht sich dein Ja\?/, end: false });
        await step('Ja ohne offene Rückfrage (ohne Zuhause)', new Conversation(fixedSkill(null).skill), intent('AMAZON.YesIntent'), {
            text: 'Worauf bezieht sich dein Ja? Sag zum Beispiel: ich wohne an der Haltestelle Ostplatz.', end: false
        });
        check('Uni nicht gespeichert', !store.data[USER_ID].places.uni);

        await step('Ort löschen', new Conversation(skill), intent('DeletePlaceIntent', place('arbeit')), { text: 'Arbeit ist gelöscht.', end: true });
        c = new Conversation(skill);
        await step('Weiteren Ort später speichern (Uni)', c, intent('SetPlaceIntent', place('uni'), stop('universität süd', 'de:08421:1240')), {
            text: 'Ich speichere die Haltestelle Universität Süd in Ulm für Uni. Richtig?', end: false
        });
        await step('Ja -> Uni gespeichert', c, intent('AMAZON.YesIntent'), {
            text: 'Gespeichert: Für Uni nehme ich die Haltestelle Universität Süd in Ulm. Möchtest du noch einen Ort speichern?', end: false
        });
        await step('Nein -> nennt neu gespeicherten Ort (Uni)', c, intent('AMAZON.NoIntent'), {
            text: /^Alles klar.*wann muss ich los zur Uni/, end: false
        });
        await step('Weiteren Ort danach speichern (Stadt) -> kein "du bist startklar"', c, intent('SetPlaceIntent', place('stadt'), stop('rathaus ulm', 'de:08421:1002')), {
            text: 'Ich speichere die Haltestelle Rathaus Ulm für Stadt. Richtig?', end: false
        });
        await step('Ja -> Stadt gespeichert', c, intent('AMAZON.YesIntent'), {
            text: 'Gespeichert: Für Stadt nehme ich die Haltestelle Rathaus Ulm. Möchtest du noch einen Ort speichern?', end: false
        });
        await step('Nein -> kurz mit Stadt (ohne "du bist startklar")', c, intent('AMAZON.NoIntent'), {
            text: 'Alles klar. Frag mich zum Beispiel: wann muss ich los in die Stadt?', end: false
        });
        c = new Conversation(skill);
        await step('Alle Daten löschen: Rückfrage', c, intent('DeleteProfileIntent'), { text: 'Soll ich wirklich dein Zuhause und alle Orte löschen?', end: false });
        await step('Ja -> gelöscht', c, intent('AMAZON.YesIntent'), { text: 'Erledigt. Ich habe dein Zuhause und alle Orte gelöscht.', end: true });
        check('Profil ist leer', !store.data[USER_ID]);

        await step('Hilfe nennt Datenlöschung', new Conversation(skill), intent('AMAZON.HelpIntent'), { text: /^Frag mich zum Beispiel.*lösche alle meine Daten/, end: false });
        await step('Fallback (ohne Zuhause) nennt Zuhause-Beispiel', new Conversation(skill), intent('AMAZON.FallbackIntent'), {
            text: 'Das habe ich leider nicht verstanden. Sag zum Beispiel: ich wohne an der Haltestelle Ostplatz.', end: false
        });
        const famProfile = { home: { stopId: OSTPLATZ, name: 'Ostplatz', town: 'Ulm', walkMinutes: 4 }, places: { familie: { stopId: 'de:08421:1002', name: 'Rathaus Ulm', town: 'Ulm', nicknames: [] } } };
        const { skill: famSkill } = fixedSkill(famProfile);
        await step('Start mit Familie nutzt "zu meiner Familie" im Prompt und Reprompt', new Conversation(famSkill), LAUNCH, {
            text: 'Wohin möchtest du? Frag zum Beispiel: wann muss ich los zu meiner Familie.',
            end: false,
            extra: (r) => (r.response.reprompt && r.response.reprompt.outputSpeech.ssml.includes('zu meiner Familie')
                ? null : `Reprompt erwartet "zu meiner Familie", war: ${JSON.stringify(r.response.reprompt)}`)
        });
        await step('Fallback mit gespeichertem Ort nutzt diesen Ort', new Conversation(famSkill), intent('AMAZON.FallbackIntent'), {
            text: 'Das habe ich leider nicht verstanden. Frag zum Beispiel: wann muss ich los zu meiner Familie?', end: false
        });
        await step('Stopp', new Conversation(skill), intent('AMAZON.StopIntent'), { text: 'Tschüss!', end: true });
    } finally {
        restore();
    }
}

(async () => {
    if (!process.argv.includes('--offline')) {
        await liveTests();
    }
    await simulatedTests();
    await dialogTests();
    console.log(`\n${passed} bestanden, ${failures.length} fehlgeschlagen`);
    if (failures.length) {
        console.log(`Fehlgeschlagen: ${failures.join('; ')}`);
        process.exit(1);
    }
})().catch((err) => {
    console.error('Test abgebrochen:', err);
    process.exit(1);
});
