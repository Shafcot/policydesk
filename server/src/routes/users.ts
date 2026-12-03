import { Router } from 'express';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { users } from '../db/schema.js';
import { AGENT_STATUSES } from '../domain.js';
import { ah } from '../lib/http.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { callsTodayByUser, getSettings } from '../services/rules.js';
import { updateReturning } from '../db/helpers.js';
import { publicUser } from './auth.js';

export const usersRouter = Router();

/** Team list with today's call counts (everyone on the team sees it). */
usersRouter.get('/', ah<AuthedRequest>(async (req, res) => {
  const list = await db.query.users.findMany({ where: and(eq(users.agencyId, req.user.agencyId), eq(users.active, true)), orderBy: asc(users.name) });
  const today = await callsTodayByUser(req.user.agencyId);
  const hidden = new Set((await getSettings(req.user.agencyId)).hiddenFromReports ?? []);
  res.json(list.map((u) => ({ ...publicUser(u), invited: !!u.inviteToken, callsToday: today.get(u.id) ?? 0, onReports: !hidden.has(u.id) })));
}));

usersRouter.patch('/me/status', ah<AuthedRequest>(async (req, res) => {
  const { status } = z.object({ status: z.enum(AGENT_STATUSES) }).parse(req.body);
  const [u] = await updateReturning(db, users, { status }, eq(users.id, req.user.id));
  res.json(publicUser(u));
}));

usersRouter.patch('/me/prefs', ah<AuthedRequest>(async (req, res) => {
  const { notifyByEmail } = z.object({ notifyByEmail: z.boolean() }).parse(req.body);
  const [u] = await updateReturning(db, users, { notifyByEmail }, eq(users.id, req.user.id));
  res.json(publicUser(u));
}));
