/* *
 * Spatzenbus - sagt dir, wann du losmusst und wie du von zu Hause zu deinen Orten kommst.
 * Verbindungen: EFA-BW (NVBW / MobiData BW). Haltestellen: SWU-Netz (lambda/stops.json,
 * erzeugt von scripts/build-model.js). Anforderungen: REQUIREMENTS.md.
 * */
const Alexa = require('ask-sdk-core');
const { PLACES, normalize, resolvedSlotValues, resolvePlace, nicknameOwner, nicknameEntitiesDirective } = require('./places');
const { findJourneys, EfaError } = require('./efa');
const speech = require('./speech');
const { DynamoDbStore } = require('./store');
const STOPS = require('./stops.json');

const MAX_TRAVEL_MINUTES = 90;
const NEXT_DEPARTURES_COUNT = 3;
const MAX_NICKNAME_LENGTH = 40;
const MAX_NICKNAMES_PER_PLACE = 10;

const QUERIES = {
    NextDepartureIntent: 'next',
    LeaveTimeIntent: 'leave',
    NextDeparturesIntent: 'list',
    RouteIntent: 'route'
};

// Alle Slots je Intent; Dialog.ElicitSlot braucht beim Intent-Wechsel den vollständigen Intent
const INTENT_SLOTS = {
    NextDepartureIntent: ['place'],
    LeaveTimeIntent: ['place'],
    NextDeparturesIntent: ['place'],
    RouteIntent: ['place'],
    SetHomeIntent: ['stop'],
    SetWalkTimeIntent: ['minutes'],
    SetPlaceIntent: ['place', 'stop'],
    DeletePlaceIntent: ['place'],
    AddNicknameIntent: ['nickname', 'place']
};

const MESSAGES = {
    help: [
        'Frag mich zum Beispiel: wann muss ich los zur Arbeit, wann kommt der nächste Bus in die Stadt, oder: wie komme ich zur Uni.',
        'Einstellungen änderst du mit Sätzen wie: meine Arbeit ist an der Haltestelle Rathaus Ulm, ich laufe vier Minuten zur Haltestelle, welche Orte kennst du, oder: lösche alle meine Daten.',
        'Was möchtest du?'
    ],
    helpReprompt: 'Frag zum Beispiel: wann muss ich los zur Arbeit?',
    fallback: 'Das habe ich leider nicht verstanden. Frag zum Beispiel: wann muss ich los zur Arbeit?',
    goodbye: 'Tschüss!',
    yesNoReprompt: 'Sag bitte ja oder nein.',
    askHome: 'An welcher Haltestelle wohnst du?',
    homeExample: 'Sag zum Beispiel: ich wohne an der Haltestelle Ostplatz.',
    askWalk: 'Wie viele Minuten läufst du von der Haustür dorthin?',
    walkExample: 'Sag zum Beispiel: ich laufe vier Minuten.',
    askPlace: 'Welchen Ort möchtest du speichern? Zum Beispiel Arbeit, Uni, Stadt oder Bahnhof.',
    placeExample: 'Sag zum Beispiel: meine Arbeit ist an der Haltestelle Rathaus Ulm.',
    efaError: 'Der externe Fahrplandienst ist gerade nicht erreichbar. Bitte versuch es in einem Moment noch einmal.',
    genericError: 'Entschuldigung, da ist etwas schiefgelaufen. Bitte versuch es noch einmal.'
};

// Zeitquelle, in Tests ersetzbar
const deps = { now: () => new Date() };

// ---------- Hilfsfunktionen ----------

function intentName(h) {
    return Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' ? Alexa.getIntentName(h.requestEnvelope) : null;
}

function slot(h, name) {
    return Alexa.getSlot(h.requestEnvelope, name);
}

function intentWith(name, values = {}) {
    const slots = {};
    for (const slotName of INTENT_SLOTS[name]) {
        slots[slotName] = { name: slotName, confirmationStatus: 'NONE' };
        if (values[slotName] !== undefined) {
            slots[slotName].value = values[slotName];
        }
    }
    return { name, confirmationStatus: 'NONE', slots };
}

function answer(h, text) {
    return h.responseBuilder.speak(speech.toSsml(text)).withShouldEndSession(true).getResponse();
}

function ask(h, text, reprompt) {
    return h.responseBuilder.speak(speech.toSsml(text)).reprompt(speech.toSsml(reprompt || text)).getResponse();
}

// Fragt nach einem Slot innerhalb desselben Intents (auf LaunchRequest oder Intent-Wechsel lehnt die Alexa-App Dialog.ElicitSlot ab)
function elicit(h, targetIntent, slotName, text, values) {
    if (intentName(h) !== targetIntent) {
        return ask(h, text);
    }
    return h.responseBuilder
        .speak(speech.toSsml(text))
        .reprompt(speech.toSsml(text))
        .addElicitSlotDirective(slotName, intentWith(targetIntent, values))
        .getResponse();
}

function getPending(h) {
    return h.attributesManager.getSessionAttributes().pending || null;
}

function setPending(h, pending) {
    const session = h.attributesManager.getSessionAttributes();
    session.pending = pending;
    h.attributesManager.setSessionAttributes(session);
}

async function loadProfile(h) {
    const profile = await h.attributesManager.getPersistentAttributes();
    profile.places = profile.places || {};
    return profile;
}

async function saveProfile(h, profile) {
    profile.version = 1;
    h.attributesManager.setPersistentAttributes(profile);
    await h.attributesManager.savePersistentAttributes();
}

function walkMinutes(profile) {
    return (profile.home && profile.home.walkMinutes) || 0;
}

function savedPlaceKeys(profile) {
    return Object.keys(PLACES).filter((key) => profile.places[key]);
}

function userTo(key) {
    return PLACES[key].userTo || PLACES[key].to;
}

function listOr(items) {
    return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} oder ${items[items.length - 1]}`;
}

function startHomeSetup(h, intro) {
    const parts = Array.isArray(intro) ? [...intro] : (intro ? [intro] : []);
    parts.push(`${MESSAGES.askHome} ${MESSAGES.homeExample}`);
    return ask(h, parts, MESSAGES.homeExample);
}

const STOP_NUMERALS = { ii: 'zwei', iii: 'drei', iv: 'vier', 2: 'zwei', 3: 'drei', 4: 'vier' };

function normalizeStopText(text) {
    return normalize(text)
        .replace(/^(haltestelle|bushaltestelle|straßenbahnhaltestelle|station)\s+/i, '')
        .replace(/[-/]+/g, ' ')
        .replace(/\b(ii|iii|iv|2|3|4)\b/g, (m) => STOP_NUMERALS[m])
        .replace(/\s+/g, ' ')
        .trim();
}

function stopMatchesSpoken(stop, spoken) {
    const candidates = [stop.name, stop.swu, speech.stopLabel(stop)];
    if (stop.town && !stop.name.includes(stop.town)) {
        candidates.push(`${stop.name} ${stop.town}`, `${stop.town} ${stop.name}`);
    }
    return candidates.some((c) => c && normalizeStopText(c) === spoken);
}

// Haltestelle aus dem STOP-Slot: { spoken, matches: [{ stopId, name, town }] } oder null
function resolveStop(stopSlot) {
    if (!stopSlot || !stopSlot.value) {
        return null;
    }
    const spoken = normalizeStopText(stopSlot.value);
    let ids = resolvedSlotValues(stopSlot).map((v) => v.id.replace(/_/g, ':')).filter((id) => STOPS[id]);
    if (ids.length === 0) {
        ids = Object.keys(STOPS).filter((id) => stopMatchesSpoken(STOPS[id], spoken));
    }
    let unique = [...new Set(ids)];
    if (unique.length > 1) {
        const exact = unique.filter((id) => stopMatchesSpoken(STOPS[id], spoken));
        if (exact.length === 1) {
            unique = exact;
        }
    }
    return {
        spoken: stopSlot.value,
        matches: unique.map((id) => ({ stopId: id, name: STOPS[id].name, town: STOPS[id].town }))
    };
}

// Nachfrage, solange nicht genau eine Haltestelle erkannt ist (FR-S3)
function askForStop(h, targetIntent, values, resolved, question) {
    if (!resolved) {
        return elicit(h, targetIntent, 'stop', question, values);
    }
    if (resolved.matches.length === 0) {
        const spokenStop = resolved.spoken.replace(/^(haltestelle|bushaltestelle|straßenbahnhaltestelle|station)\s+/i, '');
        return elicit(h, targetIntent, 'stop',
            `Die Haltestelle ${spokenStop} kenne ich nicht. Ich kenne nur Haltestellen in Ulm und Neu-Ulm. ${question}`, values);
    }
    if (resolved.matches.length > 3) {
        return elicit(h, targetIntent, 'stop',
            `Zu ${resolved.spoken} passen mehrere Haltestellen. Sag bitte den genauen Namen, zum Beispiel `
            + `${listOr(resolved.matches.slice(0, 2).map(speech.stopLabel))}.`, values);
    }
    return elicit(h, targetIntent, 'stop', `Meinst du ${listOr(resolved.matches.map(speech.stopLabel))}?`, values);
}

function singleStop(resolved) {
    return resolved && resolved.matches.length === 1 ? resolved.matches[0] : null;
}

// FR-S5: Warnung, wenn der Ort von zu Hause aus nicht sinnvoll erreichbar ist
async function reachabilityWarning(home, stop) {
    if (stop.stopId === home.stopId) {
        return 'Achtung: Das ist deine Haltestelle zu Hause.';
    }
    try {
        const [journey] = await findJourneys(home.stopId, stop.stopId, deps.now(), 1);
        if (!journey) {
            return 'Achtung: Ich finde gerade keine Verbindung von zu Hause dorthin.';
        }
        const total = speech.minutesBetween(journey.departure, journey.arrival);
        return total > MAX_TRAVEL_MINUTES ? `Achtung: Die Fahrt dorthin dauert ${speech.minutes(total)}.` : '';
    } catch (error) {
        console.error('Erreichbarkeit nicht prüfbar:', error);
        return 'Ich konnte die Verbindung gerade nicht prüfen.';
    }
}

// ---------- Abfragen ----------

const LaunchRequestHandler = {
    canHandle(h) {
        return Alexa.getRequestType(h.requestEnvelope) === 'LaunchRequest' || intentName(h) === 'ReopenIntent';
    },
    async handle(h) {
        setPending(h, null);
        const profile = await loadProfile(h);
        if (!profile.home) {
            return startHomeSetup(h, [
                'Willkommen beim Ulmer Fahrplan für Bus und Bahn in Ulm und Neu-Ulm!',
                'Wir richten in drei kurzen Schritten deine Starthaltestelle, deinen Fußweg und ein erstes Ziel ein.',
                'Schritt eins:'
            ]);
        }
        if (profile.home.walkMinutes === undefined) {
            return ask(h, [MESSAGES.askWalk, MESSAGES.walkExample], MESSAGES.walkExample);
        }
        const keys = savedPlaceKeys(profile);
        if (keys.length === 0) {
            return ask(h, ['Du hast noch keine Orte gespeichert.', MESSAGES.askPlace, MESSAGES.placeExample], MESSAGES.placeExample);
        }
        const examples = listOr(keys.slice(0, 2).map(userTo));
        const reprompt = `Frag zum Beispiel: wann muss ich los ${userTo(keys[0])}?`;
        return ask(h, `Wohin möchtest du? Frag zum Beispiel: wann muss ich los ${examples}.`, reprompt);
    }
};

const QueryIntentHandler = {
    canHandle(h) {
        return Boolean(QUERIES[intentName(h)]);
    },
    async handle(h) {
        const name = intentName(h);
        const profile = await loadProfile(h);
        if (!profile.home) {
            return startHomeSetup(h, 'Dafür brauche ich zuerst deine Haltestelle zu Hause. ');
        }
        const place = resolvePlace(slot(h, 'place'), profile);
        if (!place) {
            return elicit(h, name, 'place', 'Wohin möchtest du?');
        }
        if (place.unknown) {
            const saved = savedPlaceKeys(profile).map((key) => PLACES[key].label);
            const hint = saved.length
                ? `Gespeichert ${saved.length === 1 ? 'ist' : 'sind'} ${speech.listOf(saved)}.`
                : 'Du hast noch keine Orte gespeichert.';
            return elicit(h, name, 'place', `${place.unknown} kenne ich nicht. ${hint} Wohin möchtest du?`);
        }
        const meta = PLACES[place.key];
        const target = profile.places[place.key];
        if (!target) {
            return ask(h, `${meta.label} hast du noch nicht gespeichert. Sag zum Beispiel: speichere für ${meta.label} die Haltestelle Rathaus Ulm.`,
                `Sag zum Beispiel: speichere für ${meta.label} die Haltestelle Rathaus Ulm.`);
        }
        if (target.stopId === profile.home.stopId) {
            return answer(h, `${meta.label} ist bereits deine Haltestelle zu Hause.`);
        }

        const now = deps.now();
        const home = { ...profile.home, walkMinutes: walkMinutes(profile) };
        const departAt = new Date(now.getTime() + home.walkMinutes * 60000);
        const kind = QUERIES[name];
        const journeys = await findJourneys(home.stopId, target.stopId, departAt, kind === 'list' ? NEXT_DEPARTURES_COUNT : 1);
        if (journeys.length === 0) {
            return answer(h, `Ich habe gerade keine Verbindung ${meta.to} gefunden.`);
        }
        const ctx = { now, home };
        const texts = {
            next: () => speech.nextDeparture(journeys[0], meta, ctx),
            leave: () => speech.leaveTime(journeys[0], meta, ctx),
            list: () => speech.nextDepartures(journeys, meta, ctx),
            route: () => speech.route(journeys[0], meta, ctx)
        };
        return answer(h, texts[kind]());
    }
};

// ---------- Einstellungen ----------

const SetHomeIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'SetHomeIntent';
    },
    handle(h) {
        const resolved = resolveStop(slot(h, 'stop'));
        const stop = singleStop(resolved);
        if (!stop) {
            return askForStop(h, 'SetHomeIntent', {}, resolved, MESSAGES.askHome);
        }
        setPending(h, { action: 'setHome', stop });
        return ask(h, `Ich speichere ${speech.stopLabel(stop)} als deine Haltestelle zu Hause. Richtig?`, MESSAGES.yesNoReprompt);
    }
};

const SetWalkTimeIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'SetWalkTimeIntent';
    },
    async handle(h) {
        const minutesSlot = slot(h, 'minutes');
        const raw = minutesSlot && minutesSlot.value;
        const value = Number(raw);
        if (!raw || !Number.isInteger(value) || value < 0 || value > 60) {
            const text = raw ? `Bitte sag eine Zahl zwischen 0 und 60. ${MESSAGES.askWalk}` : MESSAGES.askWalk;
            return elicit(h, 'SetWalkTimeIntent', 'minutes', text);
        }
        const profile = await loadProfile(h);
        if (!profile.home) {
            return startHomeSetup(h, 'Speichere zuerst dein Zuhause. ');
        }
        profile.home.walkMinutes = value;
        await saveProfile(h, profile);
        if (savedPlaceKeys(profile).length === 0) {
            setPending(h, { action: 'offerPlace' });
            return ask(h, [
                `Gespeichert: ${speech.minutes(value)} Fußweg.`,
                'Letzter Schritt: Speicher dein erstes Ziel, wie Arbeit, Uni, Stadt oder Bahnhof.',
                MESSAGES.placeExample
            ], MESSAGES.placeExample);
        }
        return answer(h, `Gespeichert: ${speech.minutes(value)} Fußweg.`);
    }
};

const SetPlaceIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'SetPlaceIntent';
    },
    async handle(h) {
        const profile = await loadProfile(h);
        if (!profile.home) {
            return startHomeSetup(h, 'Speichere zuerst dein Zuhause. ');
        }
        const place = resolvePlace(slot(h, 'place'), profile);
        if (!place) {
            return elicit(h, 'SetPlaceIntent', 'place', MESSAGES.askPlace);
        }
        if (place.unknown) {
            const all = speech.listOf(Object.values(PLACES).map((p) => p.label));
            return elicit(h, 'SetPlaceIntent', 'place',
                `${place.unknown} gibt es in meiner Liste nicht. Möglich sind ${all}. Welchen Ort möchtest du speichern?`);
        }
        const meta = PLACES[place.key];
        const resolved = resolveStop(slot(h, 'stop'));
        const stop = singleStop(resolved);
        if (!stop) {
            return askForStop(h, 'SetPlaceIntent', { place: meta.label }, resolved,
                `Welche Haltestelle soll ich für ${meta.label} speichern?`);
        }
        const warning = await reachabilityWarning(profile.home, stop);
        setPending(h, { action: 'setPlace', place: place.key, stop });
        const question = warning ? `${warning} Trotzdem speichern?` : 'Richtig?';
        return ask(h, `Ich speichere die Haltestelle ${speech.stopLabel(stop)} für ${meta.label}. ${question}`, MESSAGES.yesNoReprompt);
    }
};

const DeletePlaceIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'DeletePlaceIntent';
    },
    async handle(h) {
        const profile = await loadProfile(h);
        const place = resolvePlace(slot(h, 'place'), profile);
        if (!place) {
            return elicit(h, 'DeletePlaceIntent', 'place', 'Welchen Ort soll ich löschen?');
        }
        if (place.unknown) {
            return answer(h, `${place.unknown} kenne ich nicht.`);
        }
        const { label } = PLACES[place.key];
        if (!profile.places[place.key]) {
            return answer(h, `${label} ist nicht gespeichert.`);
        }
        delete profile.places[place.key];
        await saveProfile(h, profile);
        return answer(h, `${label} ist gelöscht.`);
    }
};

const ListPlacesIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'ListPlacesIntent';
    },
    async handle(h) {
        const profile = await loadProfile(h);
        if (!profile.home) {
            return startHomeSetup(h, 'Du hast noch nichts gespeichert. ');
        }
        const parts = [`Dein Zuhause ist ${speech.stopLabel(profile.home)}, mit ${speech.minutes(walkMinutes(profile))} Fußweg.`];
        const keys = savedPlaceKeys(profile);
        const places = keys.map((key) => {
            const saved = profile.places[key];
            const nicknames = saved.nicknames || [];
            return `${PLACES[key].label}: ${speech.stopLabel(saved)}${nicknames.length ? `, auch genannt ${speech.listOf(nicknames)}` : ''}`;
        });
        parts.push(places.length ? `Deine Orte: ${places.join('; ')}.` : 'Du hast noch keine Orte gespeichert.');
        parts.push('Möchtest du eine Verbindung abfragen oder etwas ändern?');
        const reprompt = keys.length ? `Frag zum Beispiel: wann muss ich los ${userTo(keys[0])}?` : MESSAGES.placeExample;
        return ask(h, parts, reprompt);
    }
};

const AddNicknameIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'AddNicknameIntent';
    },
    async handle(h) {
        const profile = await loadProfile(h);
        const nicknameSlot = slot(h, 'nickname');
        const nickname = normalize(nicknameSlot && nicknameSlot.value);
        const place = resolvePlace(slot(h, 'place'), profile);
        if (!nickname) {
            return elicit(h, 'AddNicknameIntent', 'nickname',
                'Welchen Spitznamen möchtest du hinzufügen? Sag zum Beispiel: nenne Sport auch Kletterhalle.',
                { place: place && place.key ? PLACES[place.key].label : undefined });
        }
        if (nickname.length > MAX_NICKNAME_LENGTH) {
            return answer(h, 'Dieser Spitzname ist zu lang. Bitte wähle ein kürzeres Wort.');
        }
        if (!place) {
            return elicit(h, 'AddNicknameIntent', 'place', `Zu welchem Ort gehört ${nickname}?`, { nickname });
        }
        if (place.unknown) {
            return answer(h, `${place.unknown} kenne ich nicht.`);
        }
        const { label } = PLACES[place.key];
        const target = profile.places[place.key];
        if (!target) {
            return answer(h, `${label} hast du noch nicht gespeichert. Speichere zuerst eine Haltestelle dafür.`);
        }
        const owner = nicknameOwner(nickname, profile);
        if (owner && owner.builtin) {
            return answer(h, owner.builtin === place.key
                ? `${nickname} verstehe ich schon als ${label}.`
                : `${nickname} ist schon ein fester Name für ${PLACES[owner.builtin].label}.`);
        }
        if (owner && owner.user === place.key) {
            return answer(h, `${nickname} kenne ich schon als ${label}.`);
        }
        if ((target.nicknames || []).length >= MAX_NICKNAMES_PER_PLACE) {
            return answer(h, `Für ${label} sind schon ${MAX_NICKNAMES_PER_PLACE} Spitznamen gespeichert.`);
        }
        if (owner && owner.user) {
            setPending(h, { action: 'moveNickname', nickname, from: owner.user, to: place.key });
            return ask(h, `${nickname} gehört gerade zu ${PLACES[owner.user].label}. Soll es jetzt zu ${label} gehören?`,
                MESSAGES.yesNoReprompt);
        }
        target.nicknames = [...(target.nicknames || []), nickname];
        await saveProfile(h, profile);
        const example = `Frag mich zum Beispiel: wann muss ich los ${userTo(place.key)}?`;
        return ask(h, [`Okay, ab jetzt verstehe ich ${nickname} als ${label}.`, example], example);
    }
};

const DeleteProfileIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'DeleteProfileIntent';
    },
    handle(h) {
        setPending(h, { action: 'deleteProfile' });
        return ask(h, 'Soll ich wirklich dein Zuhause und alle Orte löschen?', MESSAGES.yesNoReprompt);
    }
};

// ---------- Ja / Nein zu offenen Rückfragen ----------

const YesIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'AMAZON.YesIntent';
    },
    async handle(h) {
        const pending = getPending(h);
        setPending(h, null);
        const profile = await loadProfile(h);
        if (!pending) {
            const reprompt = !profile.home ? MESSAGES.homeExample : MESSAGES.helpReprompt;
            return ask(h, `Worauf bezieht sich dein Ja? ${reprompt}`, reprompt);
        }
        switch (pending.action) {
        case 'setHome': {
            const walk = profile.home ? profile.home.walkMinutes : undefined;
            profile.home = { ...pending.stop };
            if (walk !== undefined) {
                profile.home.walkMinutes = walk;
            }
            await saveProfile(h, profile);
            if (walk === undefined) {
                return ask(h, [
                    'Gespeichert.',
                    'Schritt zwei: Wie viele Minuten läufst du von der Haustür dorthin? So weißt du später, wann du losmusst.',
                    MESSAGES.walkExample
                ], MESSAGES.walkExample);
            }
            return answer(h, `Gespeichert. Deine Haltestelle zu Hause ist jetzt ${speech.stopLabel(profile.home)}.`);
        }
        case 'setPlace': {
            const isFirstPlace = savedPlaceKeys(profile).length === 0;
            const previous = profile.places[pending.place];
            profile.places[pending.place] = { ...pending.stop, nicknames: (previous && previous.nicknames) || [] };
            await saveProfile(h, profile);
            setPending(h, { action: 'offerPlace', place: pending.place, isFirstPlace });
            return ask(h, [
                `Gespeichert: Für ${PLACES[pending.place].label} nehme ich die Haltestelle ${speech.stopLabel(pending.stop)}.`,
                'Möchtest du noch einen Ort speichern?'
            ], MESSAGES.yesNoReprompt);
        }
        case 'offerPlace':
            return ask(h, [MESSAGES.askPlace, MESSAGES.placeExample], MESSAGES.placeExample);
        case 'deleteProfile':
            await h.attributesManager.deletePersistentAttributes();
            return answer(h, 'Erledigt. Ich habe dein Zuhause und alle Orte gelöscht.');
        case 'moveNickname': {
            const from = profile.places[pending.from];
            const to = profile.places[pending.to];
            if (from) {
                from.nicknames = (from.nicknames || []).filter((n) => n !== pending.nickname);
            }
            if (to) {
                to.nicknames = [...(to.nicknames || []), pending.nickname];
            }
            await saveProfile(h, profile);
            const example = `Frag mich zum Beispiel: wann muss ich los ${userTo(pending.to)}?`;
            return ask(h, [`Okay, ${pending.nickname} gehört jetzt zu ${PLACES[pending.to].label}.`, example], example);
        }
        default:
            return answer(h, MESSAGES.genericError);
        }
    }
};

const NoIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'AMAZON.NoIntent';
    },
    async handle(h) {
        const pending = getPending(h);
        setPending(h, null);
        if (!pending) {
            return answer(h, 'Okay.');
        }
        if (pending.action === 'setHome') {
            const profile = await loadProfile(h);
            if (profile.home) {
                if (savedPlaceKeys(profile).length === 0) {
                    setPending(h, { action: 'offerPlace' });
                    return ask(h, [
                        `Okay, deine Haltestelle zu Hause bleibt ${speech.stopLabel(profile.home)}.`,
                        'Speicher jetzt dein erstes Ziel, wie Arbeit, Uni, Stadt oder Bahnhof.',
                        MESSAGES.placeExample
                    ], MESSAGES.placeExample);
                }
                return answer(h, `Okay, deine Haltestelle zu Hause bleibt ${speech.stopLabel(profile.home)}.`);
            }
            return ask(h, [`Okay. ${MESSAGES.askHome}`, MESSAGES.homeExample], MESSAGES.homeExample);
        }
        if (pending.action === 'setPlace') {
            const { label } = PLACES[pending.place];
            const example = `Sag zum Beispiel: speichere für ${label} die Haltestelle Rathaus Ulm.`;
            return ask(h, `Okay. ${example}`, example);
        }
        if (pending.action === 'offerPlace') {
            const profile = await loadProfile(h);
            const [first] = savedPlaceKeys(profile);
            if (!first) {
                return ask(h, ['Alles klar.', `Wenn du später ein Ziel speichern möchtest, sag einfach: ${MESSAGES.placeExample.replace(/^Sag zum Beispiel: /, '')}`],
                    MESSAGES.placeExample);
            }
            const targetKey = (pending.place && profile.places[pending.place]) ? pending.place : first;
            const to = userTo(targetKey);
            if (pending.isFirstPlace) {
                const example = `Frag mich ab jetzt zum Beispiel: wann muss ich los ${to}, wann fährt der nächste Bus, oder: wie komme ich ${to}.`;
                return ask(h, ['Alles klar, du bist startklar!', example], `Frag zum Beispiel: wann muss ich los ${to}?`);
            }
            const example = `Frag mich zum Beispiel: wann muss ich los ${to}?`;
            return ask(h, `Alles klar. ${example}`, example);
        }
        return answer(h, 'Okay, ich ändere nichts.');
    }
};

// ---------- Standard-Intents ----------

const HelpIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'AMAZON.HelpIntent';
    },
    handle(h) {
        return ask(h, MESSAGES.help, MESSAGES.helpReprompt);
    }
};

const CancelAndStopIntentHandler = {
    canHandle(h) {
        return ['AMAZON.CancelIntent', 'AMAZON.StopIntent', 'AMAZON.NavigateHomeIntent'].includes(intentName(h));
    },
    handle(h) {
        return answer(h, MESSAGES.goodbye);
    }
};

const FallbackIntentHandler = {
    canHandle(h) {
        return intentName(h) === 'AMAZON.FallbackIntent';
    },
    async handle(h) {
        const profile = await loadProfile(h);
        if (!profile.home) {
            return ask(h, ['Das habe ich leider nicht verstanden.', MESSAGES.homeExample], MESSAGES.homeExample);
        }
        if (profile.home.walkMinutes === undefined) {
            return ask(h, ['Das habe ich leider nicht verstanden.', MESSAGES.walkExample], MESSAGES.walkExample);
        }
        const keys = savedPlaceKeys(profile);
        if (keys.length === 0) {
            return ask(h, ['Das habe ich leider nicht verstanden.', MESSAGES.placeExample], MESSAGES.placeExample);
        }
        const reprompt = `Frag zum Beispiel: wann muss ich los ${userTo(keys[0])}?`;
        return ask(h, `Das habe ich leider nicht verstanden. ${reprompt}`, reprompt);
    }
};

const SessionEndedRequestHandler = {
    canHandle(h) {
        return Alexa.getRequestType(h.requestEnvelope) === 'SessionEndedRequest';
    },
    handle(h) {
        console.log(`Session beendet: ${JSON.stringify(h.requestEnvelope.request)}`);
        return h.responseBuilder.getResponse();
    }
};

const ErrorHandler = {
    canHandle() {
        return true;
    },
    handle(h, error) {
        console.error('Fehler:', error);
        return answer(h, error instanceof EfaError ? MESSAGES.efaError : MESSAGES.genericError);
    }
};

// ---------- Interceptors ----------

// Eine offene Rückfrage gilt nur für die direkt folgende Antwort (Ja/Nein)
const ClearPendingInterceptor = {
    process(h) {
        if (!['AMAZON.YesIntent', 'AMAZON.NoIntent'].includes(intentName(h))) {
            setPending(h, null);
        }
    }
};

// FR-P3: eigene Spitznamen als dynamische Entitäten, sobald eine Sitzung offen bleibt
// Alexa verbietet Dialog.UpdateDynamicEntities zusammen mit anderen Dialog.*-Direktiven (z. B. Dialog.ElicitSlot)
const NicknameEntitiesInterceptor = {
    async process(h, response) {
        if (!response || response.shouldEndSession !== false) {
            return;
        }
        if ((response.directives || []).some((d) => d.type && d.type.startsWith('Dialog.'))) {
            return;
        }
        const session = h.attributesManager.getSessionAttributes();
        if (session.entitiesSent) {
            return;
        }
        const directive = nicknameEntitiesDirective(await h.attributesManager.getPersistentAttributes());
        if (directive) {
            response.directives = [...(response.directives || []), directive];
            session.entitiesSent = true;
            h.attributesManager.setSessionAttributes(session);
        }
    }
};

function createSkill({ store, now } = {}) {
    if (now) {
        deps.now = now;
    }
    return Alexa.SkillBuilders.custom()
        .addRequestHandlers(
            LaunchRequestHandler,
            QueryIntentHandler,
            SetHomeIntentHandler,
            SetWalkTimeIntentHandler,
            SetPlaceIntentHandler,
            DeletePlaceIntentHandler,
            ListPlacesIntentHandler,
            AddNicknameIntentHandler,
            DeleteProfileIntentHandler,
            YesIntentHandler,
            NoIntentHandler,
            HelpIntentHandler,
            CancelAndStopIntentHandler,
            FallbackIntentHandler,
            SessionEndedRequestHandler)
        .addRequestInterceptors(ClearPendingInterceptor)
        .addResponseInterceptors(NicknameEntitiesInterceptor)
        .addErrorHandlers(ErrorHandler)
        .withPersistenceAdapter(store)
        .create();
}

let skill;

exports.handler = async (event, context) => {
    if (!skill) {
        console.log(`Ulmer Fahrplan startet mit Node ${process.version}`);
        skill = createSkill({
            store: new DynamoDbStore({
                tableName: process.env.DYNAMODB_PERSISTENCE_TABLE_NAME,
                region: process.env.DYNAMODB_PERSISTENCE_REGION
            })
        });
    }
    return skill.invoke(event, context);
};

exports.createSkill = createSkill;
