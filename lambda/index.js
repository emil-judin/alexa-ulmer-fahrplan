/* *
 * DING Fahrplan – sagt an, wann der nächste Bus in die Stadt fährt.
 * Datenquelle: SWU Mobility API (https://api.swu.de/mobility/, CC-0, ohne Auth).
 * */
const https = require('https');
const Alexa = require('ask-sdk-core');

// Steig, von dem die Busse in die Stadt abfahren: Ostplatz Steig A (Linien 4 und 15 Richtung Innenstadt).
// Seit 2026 verwendet SWU für diesen Steig den DHID statt des alten Codes 105802.
// Haltestellen und Steige nachschlagen: /mobility/v1/stop/attributes/BaseData?StopNumber=XXXX&ContentScope=extended
const STOP_POINT_CODE = 'de:08421:1058:0:2';

// Der stoppoint-Endpunkt ignoriert DHID-Codes und liefert dann Abfahrten der ganzen Stadt.
// Deshalb werden die Abfahrten der gesamten Haltestelle abgefragt und nach Steig gefiltert.
const STOP_NUMBER = STOP_POINT_CODE.split(':')[2];
const FETCH_LIMIT = 20;
const NEXT_BUSES_COUNT = 3;
const API_TIMEOUT_MS = 5000;
const TIME_ZONE = 'Europe/Berlin';

// PassageStatus laut VersionInfo: 4 = abgefahren, 5 = durchgefahren
const DEPARTED_STATUSES = [4, 5];

// Abkürzungen aus DepartureDirectionText, die Alexa sonst buchstabiert oder falsch liest
const ABBREVIATIONS = [
    [/Böf\./g, 'Böfingen'],
    [/(^|\s)ü\./g, '$1über'],
    [/Hbf\.?/g, 'Hauptbahnhof'],
    [/Str\./g, 'Straße'],
    [/Pl\./g, 'Platz']
];

const MESSAGES = {
    help: 'Du kannst mich fragen: wann kommt der nächste Bus, oder: wann kommen die nächsten Busse. Was möchtest du wissen?',
    helpReprompt: 'Frag zum Beispiel: wann kommt der nächste Bus?',
    fallback: 'Das habe ich leider nicht verstanden. Frag zum Beispiel: wann kommt der nächste Bus?',
    goodbye: 'Tschüss!',
    noDepartures: 'Im Moment ist keine Abfahrt in die Stadt angekündigt.',
    apiError: 'Ich kann die Abfahrtszeiten gerade nicht abrufen. Bitte versuch es gleich noch einmal.',
    stopNotFound: 'Die Haltestelle wurde bei den Stadtwerken Ulm nicht gefunden. Bitte prüfe den Haltestellen-Code im Skill.',
    genericError: 'Entschuldigung, da ist etwas schiefgelaufen. Bitte versuch es noch einmal.'
};

class DepartureApiError extends Error {
    constructor(message, speech) {
        super(message);
        this.name = 'DepartureApiError';
        this.speech = speech;
    }
}

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { Accept: 'application/json' } }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    reject(new DepartureApiError(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`, MESSAGES.apiError));
                    return;
                }
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(new DepartureApiError(`Ungültiges JSON: ${e.message}`, MESSAGES.apiError));
                }
            });
        });
        req.setTimeout(API_TIMEOUT_MS, () => req.destroy(new Error(`Timeout nach ${API_TIMEOUT_MS} ms`)));
        req.on('error', (e) => reject(new DepartureApiError(e.message, MESSAGES.apiError)));
    });
}

/**
 * Liefert die nächsten noch nicht abgefahrenen Abfahrten am konfigurierten Steig.
 */
async function getDepartures(count) {
    const url = `https://api.swu.de/mobility/v1/stop/passage/Departures?StopNumber=${STOP_NUMBER}&Limit=${FETCH_LIMIT}`;
    const json = await httpGetJson(url);
    const passage = json && json.StopPassage;

    if (!passage) {
        throw new DepartureApiError(`Unerwartete Antwort: ${JSON.stringify(json).slice(0, 200)}`, MESSAGES.apiError);
    }
    if (passage.State !== 'ok') {
        // z. B. "no Stop found", "no StopPoint found"
        const notFound = /found/i.test(passage.State || '');
        throw new DepartureApiError(`API-State: ${passage.State}`, notFound ? MESSAGES.stopNotFound : MESSAGES.apiError);
    }

    return (passage.DepartureData || [])
        .filter((d) => d.StopPointCode === STOP_POINT_CODE)
        .filter((d) => !DEPARTED_STATUSES.includes(d.Status) && d.DepartureCountdown >= 0)
        .slice(0, count);
}

function escapeSsml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function directionText(departure) {
    return ABBREVIATIONS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement),
        departure.DepartureDirectionText || '').trim();
}

function formatTime(isoString) {
    return new Date(isoString).toLocaleTimeString('de-DE', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit' });
}

// DepartureCountdown und DepartureDeviation sind in Sekunden.
function countdownText(departure) {
    const minutes = Math.floor(departure.DepartureCountdown / 60);
    if (minutes < 1) {
        return 'jetzt gleich';
    }
    return minutes === 1 ? 'in einer Minute' : `in ${minutes} Minuten`;
}

function delayMinutes(departure) {
    return Math.round((departure.DepartureDeviation || 0) / 60);
}

function delayText(minutes) {
    return minutes === 1 ? 'eine Minute' : `${minutes} Minuten`;
}

function lineText(departure) {
    return `Linie ${departure.RouteName} Richtung ${directionText(departure)}`;
}

function nextBusSpeech(departure) {
    let speech = `Der nächste Bus, ${lineText(departure)}, fährt ${countdownText(departure)}, um ${formatTime(departure.DepartureTimeActual)} Uhr.`;
    const delay = delayMinutes(departure);
    if (delay >= 1) {
        speech += ` Er hat ${delayText(delay)} Verspätung, planmäßig wäre er um ${formatTime(departure.DepartureTimeScheduled)} Uhr gefahren.`;
    }
    return speech;
}

function nextBusesSpeech(departures) {
    const parts = departures.map((d) => {
        let part = `${lineText(d)} ${countdownText(d)}, um ${formatTime(d.DepartureTimeActual)} Uhr`;
        const delay = delayMinutes(d);
        if (delay >= 1) {
            part += `, ${delayText(delay)} verspätet`;
        }
        return part;
    });

    if (parts.length === 1) {
        return `Es ist nur noch eine Abfahrt angekündigt: ${parts[0]}.`;
    }
    const last = parts.pop();
    return `Die nächsten ${parts.length + 1} Busse in die Stadt: ${parts.join('; ')}; und ${last}.`;
}

async function departureResponse(handlerInput, count, buildSpeech) {
    let speech;
    try {
        const departures = await getDepartures(count);
        speech = departures.length === 0 ? MESSAGES.noDepartures : buildSpeech(departures);
    } catch (error) {
        console.error('Abfahrten konnten nicht geladen werden:', error);
        speech = error instanceof DepartureApiError ? error.speech : MESSAGES.genericError;
    }
    return handlerInput.responseBuilder
        .speak(escapeSsml(speech))
        .withShouldEndSession(true)
        .getResponse();
}

// "Alexa, öffne ding fahrplan" sagt direkt den nächsten Bus an.
const LaunchRequestHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === 'LaunchRequest';
    },
    handle(handlerInput) {
        return departureResponse(handlerInput, 1, ([first]) => nextBusSpeech(first));
    }
};

const NextCityBusIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
            && Alexa.getIntentName(handlerInput.requestEnvelope) === 'NextCityBusIntent';
    },
    handle(handlerInput) {
        return departureResponse(handlerInput, 1, ([first]) => nextBusSpeech(first));
    }
};

const NextCityBusesIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
            && Alexa.getIntentName(handlerInput.requestEnvelope) === 'NextCityBusesIntent';
    },
    handle(handlerInput) {
        return departureResponse(handlerInput, NEXT_BUSES_COUNT, nextBusesSpeech);
    }
};

const HelpIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
            && Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.HelpIntent';
    },
    handle(handlerInput) {
        return handlerInput.responseBuilder
            .speak(MESSAGES.help)
            .reprompt(MESSAGES.helpReprompt)
            .getResponse();
    }
};

const CancelAndStopIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
            && ['AMAZON.CancelIntent', 'AMAZON.StopIntent', 'AMAZON.NavigateHomeIntent']
                .includes(Alexa.getIntentName(handlerInput.requestEnvelope));
    },
    handle(handlerInput) {
        return handlerInput.responseBuilder
            .speak(MESSAGES.goodbye)
            .withShouldEndSession(true)
            .getResponse();
    }
};

const FallbackIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
            && Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.FallbackIntent';
    },
    handle(handlerInput) {
        return handlerInput.responseBuilder
            .speak(MESSAGES.fallback)
            .reprompt(MESSAGES.helpReprompt)
            .getResponse();
    }
};

const SessionEndedRequestHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === 'SessionEndedRequest';
    },
    handle(handlerInput) {
        console.log(`Session beendet: ${JSON.stringify(handlerInput.requestEnvelope.request)}`);
        return handlerInput.responseBuilder.getResponse();
    }
};

const ErrorHandler = {
    canHandle() {
        return true;
    },
    handle(handlerInput, error) {
        console.error('Unbehandelter Fehler:', error);
        return handlerInput.responseBuilder
            .speak(MESSAGES.genericError)
            .withShouldEndSession(true)
            .getResponse();
    }
};

exports.handler = Alexa.SkillBuilders.custom()
    .addRequestHandlers(
        LaunchRequestHandler,
        NextCityBusIntentHandler,
        NextCityBusesIntentHandler,
        HelpIntentHandler,
        CancelAndStopIntentHandler,
        FallbackIntentHandler,
        SessionEndedRequestHandler)
    .addErrorHandlers(
        ErrorHandler)
    .lambda();
