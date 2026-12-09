/* *
 * Deutsche Antworttexte für Verbindungen (FR-Q3 bis FR-Q7).
 * place = Eintrag aus PLACES ({ label, to }), journey = Ergebnis aus efa.findJourneys.
 * */
const { TIME_ZONE } = require('./efa');

const MODES = {
    bus: { next: 'Der nächste Bus', acc: 'den Bus', into: 'in den Bus' },
    tram: { next: 'Die nächste Straßenbahn', acc: 'die Straßenbahn', into: 'in die Straßenbahn' },
    train: { next: 'Der nächste Zug', acc: 'den Zug', into: 'in den Zug' }
};

function formatTime(date) {
    return date.toLocaleTimeString('de-DE', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit' });
}

function minutes(n) {
    return n === 1 ? 'eine Minute' : `${n} Minuten`;
}

function minutesBetween(from, to) {
    return Math.floor((to - from) / 60000);
}

function inMinutes(date, now) {
    const m = minutesBetween(now, date);
    if (m < 1) {
        return 'jetzt gleich';
    }
    if (m === 1) {
        return 'in einer Minute';
    }
    if (m < 60) {
        return `in ${m} Minuten`;
    }
    const h = Math.floor(m / 60);
    const rem = m % 60;
    const hPart = h === 1 ? 'einer Stunde' : `${h} Stunden`;
    if (rem === 0) {
        return `in ${hPart}`;
    }
    return `in ${hPart} und ${rem === 1 ? 'einer Minute' : `${rem} Minuten`}`;
}

function delayPhrase(ride) {
    if (ride.delayMinutes >= 1) {
        return `${minutes(ride.delayMinutes)} verspätet`;
    }
    if (ride.delayMinutes <= -1) {
        return `${minutes(-ride.delayMinutes)} früher`;
    }
    return '';
}

function withComma(text) {
    return text ? `, ${text}` : '';
}

function changesPhrase(journey) {
    if (journey.changes === 0) {
        return '';
    }
    return journey.changes === 1 ? 'mit einem Umstieg' : `mit ${journey.changes} Umstiegen`;
}

// "ab Willy-Brandt-Platz", wenn die erste Fahrt nicht an der Haltestelle zu Hause beginnt
function fromPhrase(ride, home) {
    return ride.fromId && ride.fromId !== home.stopId ? `ab ${ride.from}` : '';
}

function leaveMinutes(journey, now, walkMinutes) {
    return minutesBetween(now, journey.departure) - walkMinutes;
}

function walkOnly(place) {
    return `${place.to} gehst du am besten zu Fuß.`.replace(/^./, (c) => c.toUpperCase());
}

// FR-Q3: "Der nächste Bus in die Stadt, Linie 4, fährt in 12 Minuten, um 07:47 Uhr."
function nextDeparture(journey, place, ctx) {
    const ride = journey.rides[0];
    if (!ride) {
        return walkOnly(place);
    }
    return `${MODES[ride.mode].next} ${place.to}, Linie ${ride.line}, fährt ${inMinutes(ride.departure, ctx.now)}, `
        + `um ${formatTime(ride.departure)} Uhr${withComma(fromPhrase(ride, ctx.home))}`
        + `${withComma(delayPhrase(ride))}${withComma(changesPhrase(journey))}.`;
}

function leaveDate(journey, walkMinutes) {
    return new Date(journey.departure.getTime() - walkMinutes * 60000);
}

// FR-Q4: "Du musst in 6 Minuten los zur Arbeit. Die Linie 4 fährt um 07:47 Uhr."
function leaveTime(journey, place, ctx) {
    const ride = journey.rides[0];
    if (!ride) {
        return walkOnly(place);
    }
    const leave = leaveMinutes(journey, ctx.now, ctx.home.walkMinutes);
    let head;
    if (leave <= 1) {
        head = 'Du musst jetzt sofort los';
    } else if (leave >= 60) {
        head = `Du musst um ${formatTime(leaveDate(journey, ctx.home.walkMinutes))} Uhr los`;
    } else {
        head = `Du musst in ${leave} Minuten los`;
    }
    return `${head} ${place.to}. Die Linie ${ride.line} fährt um ${formatTime(ride.departure)} Uhr`
        + `${withComma(fromPhrase(ride, ctx.home))}${withComma(delayPhrase(ride))}${withComma(changesPhrase(journey))}.`;
}

// FR-Q5: die nächsten Verbindungen in Kurzform
function nextDepartures(journeys, place, ctx) {
    const items = journeys.filter((j) => j.rides.length > 0).map((j) => {
        const ride = j.rides[0];
        return `Linie ${ride.line} um ${formatTime(ride.departure)} Uhr, ${inMinutes(ride.departure, ctx.now)}`
            + `${withComma(fromPhrase(ride, ctx.home))}${withComma(delayPhrase(ride))}${withComma(changesPhrase(j))}`;
    });
    if (items.length === 0) {
        return walkOnly(place);
    }
    if (items.length === 1) {
        return `Ich habe nur eine Verbindung ${place.to} gefunden: ${items[0]}.`;
    }
    const last = items.pop();
    return `Die nächsten Verbindungen ${place.to}: ${items.join('; ')}; und ${last}.`;
}

function platformPhrase(ride) {
    return ride.platform ? `Steig ${ride.platform}` : '';
}

// FR-Q6: ganze Verbindung mit Umstiegen und Ankunft
function route(journey, place, ctx) {
    if (journey.rides.length === 0) {
        return walkOnly(place);
    }
    const leave = leaveMinutes(journey, ctx.now, ctx.home.walkMinutes);
    let firstSentence;
    if (leave <= 1) {
        firstSentence = 'Geh jetzt sofort los.';
    } else if (leave >= 60) {
        firstSentence = `Geh um ${formatTime(leaveDate(journey, ctx.home.walkMinutes))} Uhr los.`;
    } else {
        firstSentence = `Geh in ${leave} Minuten los.`;
    }
    const sentences = [firstSentence];
    let rideCount = 0;
    for (const leg of journey.legs) {
        if (leg.mode === 'walk') {
            if (leg.durationMinutes >= 1 && leg.to && leg.to !== leg.from) {
                sentences.push(`Lauf ${minutes(leg.durationMinutes)} bis ${leg.to}.`);
            }
            continue;
        }
        const mode = MODES[leg.mode];
        const direction = leg.direction ? ` Richtung ${leg.direction}` : '';
        const details = [platformPhrase(leg), delayPhrase(leg)].filter(Boolean).join(', ');
        if (rideCount === 0) {
            sentences.push(`Nimm um ${formatTime(leg.departure)} Uhr ${mode.acc} Linie ${leg.line}${direction}`
                + `${fromPhrase(leg, ctx.home) ? ` ${fromPhrase(leg, ctx.home)}` : ''}${details ? `, ${details},` : ''} bis ${leg.to}.`);
        } else {
            sentences.push(`${rideCount === 1 ? 'Dort' : 'Danach'} steigst du um ${mode.into} Linie ${leg.line}${direction}, `
                + `ab ${formatTime(leg.departure)} Uhr${withComma(details)}, bis ${leg.to}.`);
        }
        rideCount += 1;
    }
    const last = journey.rides[journey.rides.length - 1];
    const total = minutesBetween(journey.departure, journey.arrival);
    sentences.push(`Du bist um ${formatTime(journey.arrival)} Uhr an der Haltestelle ${last.to}. Die Fahrt dauert ${minutes(total)}.`);
    return sentences.join(' ');
}

// "Ostplatz in Ulm", aber "Bahnhof Neu-Ulm" statt "Bahnhof Neu-Ulm in Neu-Ulm"
function stopLabel(stop) {
    return stop.town && !stop.name.includes(stop.town) ? `${stop.name} in ${stop.town}` : stop.name;
}

function listOf(items) {
    if (items.length <= 1) {
        return items.join('');
    }
    return `${items.slice(0, -1).join(', ')} und ${items[items.length - 1]}`;
}

function escapeSsml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function toSsml(textOrParts) {
    if (Array.isArray(textOrParts)) {
        return textOrParts.filter(Boolean).map(escapeSsml).join(' <break time="300ms"/> ');
    }
    return escapeSsml(textOrParts);
}

module.exports = { nextDeparture, leaveTime, nextDepartures, route, stopLabel, listOf, minutes, minutesBetween, formatTime, escapeSsml, toSsml };
