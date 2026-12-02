const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { HttpsError } = require('firebase-functions/v2/https');

const MIN_ENTRY_CENTS = 50;
const MAX_ENTRY_CENTS = 99_999_999;
const DAY_MS = 86_400_000;
const LATE_REGISTRATION_DAYS = 7;
const FORMATS = ['Singles', 'Doubles'];
const DIVISIONS = ["Men's", "Women's", 'Mixed Doubles'];
const PARTNER_POOL_CATEGORIES = { "Men's": 'mens', "Women's": 'womens', 'Mixed Doubles': 'mixed' };
const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const TORONTO_OFFSET = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto',
  timeZoneName: 'shortOffset',
});

function entryRegistrationKey(uid, eventId, choice) {
  const hash = createHash('sha256')
    .update(JSON.stringify([uid, eventId, choice]))
    .digest('hex');
  return `entry_${hash}`;
}

function validIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('/');
}

function entryAmount(event) {
  const amount = event?.stripe_entry_fee_cents;
  if (
    event?.type !== 'Tournaments' ||
    !Number.isSafeInteger(amount) ||
    amount < MIN_ENTRY_CENTS ||
    amount > MAX_ENTRY_CENTS
  ) {
    throw new HttpsError('failed-precondition', 'This tournament has no confirmed entry fee.');
  }
  return amount;
}

function dateMillis(value) {
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function torontoMidnight(utcDay) {
  // Toronto midnight is 04:00Z or 05:00Z. At 04:00Z the offset is still
  // the midnight offset, including the days when clocks change at 02:00.
  const offset = TORONTO_OFFSET.formatToParts(new Date(utcDay + 4 * 3_600_000)).find(
    (part) => part.type === 'timeZoneName',
  )?.value;
  const hours = Number(offset?.replace('GMT', ''));
  return Number.isFinite(hours) ? utcDay - hours * 3_600_000 : NaN;
}

function endOfDeadline(raw, graceDays = 0) {
  if (!raw) return Infinity;
  const timestamp = dateMillis(raw);
  if (!Number.isFinite(timestamp)) return NaN;
  if (typeof raw !== 'string' || !LOCAL_DATE.test(raw)) return timestamp + graceDays * DAY_MS;
  if (new Date(timestamp).toISOString().slice(0, 10) !== raw) return NaN;
  return torontoMidnight(timestamp + (graceDays + 1) * DAY_MS) - 1;
}

function eventStart(event) {
  return event.startDate || event.start_date || event.date;
}

function membershipEventStart(event) {
  const start = eventStart(event);
  if (typeof start !== 'string' || !LOCAL_DATE.test(start)) return start;
  const timestamp = dateMillis(start);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== start) return NaN;
  return torontoMidnight(timestamp);
}

function eventEnd(event) {
  return event.endDate || event.end_date || eventStart(event);
}

function registrationDeadline(event) {
  const end = eventEnd(event);
  if (!end) return 0;
  return Math.min(endOfDeadline(end), endOfDeadline(event.join_last_date, LATE_REGISTRATION_DAYS));
}

function validateEntryRequest(data, uid) {
  const { eventId, choice, division, seniors, partnerName, partnerUid, combinedSkill } = data;
  if (!validIdentifier(eventId) || !FORMATS.includes(choice)) {
    throw new HttpsError('invalid-argument', 'Choose a valid tournament and draw.');
  }
  if (!DIVISIONS.includes(division) || (choice === 'Singles' && division === 'Mixed Doubles')) {
    throw new HttpsError('invalid-argument', 'Choose a valid division for this draw.');
  }
  if (seniors !== undefined && (typeof seniors !== 'boolean' || (seniors && choice !== 'Singles'))) {
    throw new HttpsError('invalid-argument', 'Choose a valid Retired Pro draw.');
  }
  if (choice === 'Singles') return { eventId, choice, division, seniors: seniors === true };
  if (partnerName !== undefined && typeof partnerName !== 'string') {
    throw new HttpsError('invalid-argument', 'Enter a valid partner name.');
  }
  const name = partnerName?.trim() || '';
  if (name && (name.length < 3 || name.length > 80 || /\d/.test(name))) {
    throw new HttpsError('invalid-argument', 'Partner names must be 3–80 characters with no numbers.');
  }
  if (partnerUid !== undefined && partnerUid !== '' && (!validIdentifier(partnerUid) || partnerUid === uid)) {
    throw new HttpsError('invalid-argument', 'Choose a valid partner.');
  }
  if (combinedSkill !== undefined && (!Number.isFinite(combinedSkill) || combinedSkill < 0 || combinedSkill > 8)) {
    throw new HttpsError('invalid-argument', 'Choose a valid doubles skill level.');
  }
  return {
    eventId,
    choice,
    division,
    partnerName: name,
    partnerUid: partnerUid || '',
    ...(combinedSkill !== undefined ? { combinedSkill } : {}),
  };
}

function participantForEntry(input, { uid, event, user, stats, prefs, partner }) {
  if (event.tournament_choice && event.tournament_choice !== input.choice) {
    throw new HttpsError('invalid-argument', 'This tournament does not offer the selected draw.');
  }
  if (
    input.seniors &&
    !String(stats.league || '')
      .toLowerCase()
      .includes('retired pro')
  ) {
    throw new HttpsError('failed-precondition', 'The Retired Pro draw requires an eligible profile.');
  }
  if (event.zones?.length && (!Array.isArray(prefs.preferred_courts) || !prefs.preferred_courts.length)) {
    throw new HttpsError('failed-precondition', 'Save your preferred courts before entering this tournament.');
  }
  if (input.partnerUid && !partner) throw new HttpsError('invalid-argument', 'Choose an existing member as partner.');
  const partnerName = input.partnerUid ? partner.name?.trim() || 'Member' : input.partnerName || '';
  const skill =
    input.choice === 'Doubles' ? Number(input.combinedSkill ?? stats.skill_level ?? 3) : Number(stats.skill_level ?? 0);
  if (!Number.isFinite(skill) || skill < 0 || skill > 8) {
    throw new HttpsError('failed-precondition', 'Save a valid skill level before registering.');
  }
  return {
    uid,
    user_name: user.name?.trim() || 'Member',
    event_id: input.eventId,
    event_name: event.title || '',
    tournament_choice: input.choice,
    division: input.division,
    doubles: partnerName,
    partner_in_app: input.choice === 'Singles' ? '' : input.partnerUid ? 'yes' : 'no',
    ...(input.partnerUid ? { partner_uid: input.partnerUid } : {}),
    ...(partnerName ? { partner_name: partnerName } : {}),
    ...(input.seniors ? { skill_group: 'Retired Pro' } : {}),
    ...(prefs.preferred_zone ? { zone: prefs.preferred_zone } : {}),
    skill,
    dateselected: [],
    status: 'active',
  };
}

function existingDraw(db, uid, eventId, choice) {
  return db
    .collection('event_participants')
    .where('event_id', '==', eventId)
    .where('uid', '==', uid)
    .where('tournament_choice', '==', choice)
    .limit(1);
}

function partnerPoolRef(db, participant) {
  if (participant.tournament_choice === 'Doubles' && !participant.doubles) {
    return db.doc(`partner_pool/${participant.event_id}/members/${participant.uid}`);
  }
  return null;
}

function writeRegistration(tx, ref, participant, source, now, pool) {
  const created_at = now.toISOString();
  tx.create(ref, { ...participant, stripe_entry_source: source, created_at });
  if (pool && !pool.exists) {
    tx.create(pool.ref, {
      uid: participant.uid,
      name: participant.user_name,
      category: PARTNER_POOL_CATEGORIES[participant.division],
      skill: participant.skill,
      created_at,
    });
  }
}

async function startTournamentEntry({
  request,
  uid,
  db,
  getSecret,
  startPaidCheckout,
  redeemMembershipEntry,
  now = new Date(),
}) {
  const input = validateEntryRequest(request.data || {}, uid);
  const key = entryRegistrationKey(uid, input.eventId, input.choice);
  const registrationRef = db.doc(`event_participants/${key}`);
  return startPaidCheckout({
    db,
    uid,
    key,
    kind: 'tournament',
    request,
    secretKey: getSecret,
    matches: (intent) => isDeepStrictEqual(intent.details?.registrationRequest, input),
    resolve: async (tx) => {
      const [eventSnap, userSnap, statsSnap, prefsSnap, registered, partnerSnap] = await Promise.all([
        tx.get(db.doc(`events/${input.eventId}`)),
        tx.get(db.doc(`users/${uid}`)),
        tx.get(db.doc(`stats/${uid}`)),
        tx.get(db.doc(`preferences/${uid}`)),
        tx.get(existingDraw(db, uid, input.eventId, input.choice)),
        input.partnerUid ? tx.get(db.doc(`users/${input.partnerUid}`)) : null,
      ]);
      if (!eventSnap.exists) throw new HttpsError('not-found', 'Tournament not found.');
      if (!userSnap.exists) throw new HttpsError('failed-precondition', 'Complete your member profile first.');
      if (!registered.empty) throw new HttpsError('already-exists', 'You already have a registration for this draw.');
      const event = eventSnap.data();
      const amountCents = entryAmount(event);
      const expiresAt = registrationDeadline(event);
      if (!Number.isFinite(expiresAt) || now.getTime() > expiresAt) {
        throw new HttpsError('failed-precondition', 'Registration has closed.');
      }
      const participant = participantForEntry(input, {
        uid,
        event,
        user: userSnap.data(),
        stats: statsSnap.data() || {},
        prefs: prefsSnap.data() || {},
        partner: partnerSnap?.data(),
      });
      const poolRef = partnerPoolRef(db, participant);
      const pool = poolRef ? await tx.get(poolRef) : null;
      if (
        await redeemMembershipEntry(tx, db, {
          uid,
          eventId: input.eventId,
          now,
          eventStartsAt: membershipEventStart(event),
        })
      ) {
        writeRegistration(tx, registrationRef, participant, 'membership', now, pool);
        return { covered: true };
      }
      return {
        amountCents,
        expiresAt,
        productName: `${event.title || 'Tournament'} · ${input.choice} entry`,
        userName: participant.user_name,
        details: { eventId: input.eventId, choice: input.choice, participant, registrationRequest: input },
      };
    },
  });
}

async function settleTournamentEntry(tx, db, intent, paymentRecord, now) {
  const { eventId, choice, participant } = intent.details || {};
  if (
    !validIdentifier(eventId) ||
    !FORMATS.includes(choice) ||
    participant?.uid !== intent.uid ||
    participant.event_id !== eventId ||
    participant.tournament_choice !== choice ||
    paymentRecord.uid !== intent.uid
  ) {
    throw new Error('Tournament intent has inconsistent registration details.');
  }
  const paidAt = new Date(paymentRecord.paid_at);
  if (!Number.isFinite(paidAt.getTime())) throw new Error('Tournament payment has an invalid timestamp.');
  const poolRef = partnerPoolRef(db, participant);
  const [eventSnap, registered, pool] = await Promise.all([
    tx.get(db.doc(`events/${eventId}`)),
    tx.get(existingDraw(db, intent.uid, eventId, choice)),
    poolRef ? tx.get(poolRef) : null,
  ]);
  const event = eventSnap.data();
  if (!event || event.type !== 'Tournaments' || (event.tournament_choice && event.tournament_choice !== choice)) {
    return { reviewReason: 'The tournament or draw changed after checkout.' };
  }
  const deadline = registrationDeadline(event);
  if (!Number.isFinite(deadline) || paidAt.getTime() > deadline || now.getTime() > endOfDeadline(eventEnd(event))) {
    return { reviewReason: 'The tournament registration closed before the payment could be applied.' };
  }
  if (!registered.empty) {
    return { reviewReason: 'The member already has a registration for this draw.' };
  }
  const ref = db.doc(`event_participants/${entryRegistrationKey(intent.uid, eventId, choice)}`);
  writeRegistration(tx, ref, participant, 'payment', paidAt, pool);
  return {};
}

module.exports = { entryRegistrationKey, startTournamentEntry, settleTournamentEntry };
