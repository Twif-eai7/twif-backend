const express = require('express')
const rateLimit = require('express-rate-limit')
const supabase = require('../supabaseClient')
const { requireAuth } = require('../middleware/auth')
const vedeeo = require('../service/vedeeoService')

const router = express.Router()
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const createLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user.id,
  handler: (_req, res) => {
    res.status(429).json({ error: 'Too many call attempts. Wait a few minutes and try again.' })
  },
})

function personName(user) {
  const meta = user?.user_metadata || {}
  return meta.full_name || meta.name || user?.email || 'eai7 user'
}

function isDirect(invite) {
  return String(invite?.conversationId || '').startsWith('direct:')
}

function conversationIdFor(a, b) {
  return `direct:${[a, b].sort().join(':')}`
}

function sendError(res, err, label) {
  console.error(`${label}:`, err.message)
  const status = Number.isInteger(err.status) ? err.status : 500
  const code = status >= 400 && status < 600 ? status : 500
  res.status(code).json({
    error: code === 500 ? 'The video call could not be started.' : err.message,
  })
}

async function findPortalUser(email) {
  const { data: member } = await supabase
    .from('organization_members')
    .select('user_id')
    .eq('email', email)
    .not('user_id', 'is', null)
    .limit(1)
    .maybeSingle()
  if (member?.user_id) {
    const { data } = await supabase.auth.admin.getUserById(member.user_id)
    if (data?.user) return data.user
  }

  const { data: portal } = await supabase
    .from('portal_users')
    .select('id')
    .eq('email', email)
    .maybeSingle()
  if (portal?.id) {
    const { data } = await supabase.auth.admin.getUserById(portal.id)
    if (data?.user) return data.user
  }

  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 })
    if (error) break
    const users = data?.users || []
    const found = users.find((user) => (user.email || '').toLowerCase() === email)
    if (found) return found
    if (users.length < 200) break
  }
  return null
}

async function loadDirectInvite(inviteId) {
  const invite = await vedeeo.getInvite(inviteId)
  if (!invite?.inviteId || !isDirect(invite)) {
    throw new vedeeo.VedeeoError('Call not found.', 404)
  }
  return invite
}

function assertParty(invite, userId, side) {
  const caller = invite.callerUserId === userId
  const callee = invite.calleeUserId === userId
  const allowed = side === 'caller' ? caller : side === 'callee' ? callee : caller || callee
  if (!allowed) throw new vedeeo.VedeeoError('This call is not yours.', 403)
}

router.use(requireAuth)

router.post('/', createLimiter, async (req, res) => {
  try {
    if (!vedeeo.isConfigured()) {
      return res.status(503).json({ error: 'Video calls are not configured yet.' })
    }
    const email = String(req.body?.email || '').trim().toLowerCase()
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email.' })
    if (email === String(req.user.email || '').toLowerCase()) {
      return res.status(400).json({ error: "Enter someone else's email." })
    }

    const callee = await findPortalUser(email)
    if (!callee) {
      return res.status(404).json({ error: 'This person is not registered on the eai7 portal.' })
    }

    const callerName = personName(req.user)
    const calleeName = personName(callee)
    const invite = await vedeeo.createInvite({
      conversationId: conversationIdFor(req.user.id, callee.id),
      callerUserId: req.user.id,
      callerName,
      calleeUserId: callee.id,
      calleeName,
      title: 'eai7 video call',
    })
    const joinUrl = vedeeo.joinUrlForRole(invite, 'host', callerName)
    if (!joinUrl) throw new vedeeo.VedeeoError('Vedeeo did not return a join link.', 502)

    res.status(201).json({
      inviteId: invite.inviteId,
      status: invite.status,
      joinUrl,
      calleeName,
      calleeEmail: email,
    })
  } catch (err) {
    sendError(res, err, 'POST /video-calls')
  }
})

router.get('/pending', async (req, res) => {
  try {
    if (!vedeeo.isConfigured()) return res.json({ invites: [] })
    const pending = await vedeeo.listPending(req.user.id)
    const invites = pending
      .filter((invite) => isDirect(invite) && vedeeo.isRinging(invite) && !vedeeo.isInviteExpired(invite))
      .map((invite) => ({
        inviteId: invite.inviteId,
        callerName: invite.callerName || 'Someone',
        title: invite.title || 'Video call',
      }))
    res.json({ invites })
  } catch (err) {
    sendError(res, err, 'GET /video-calls/pending')
  }
})

router.post('/:inviteId/accept', async (req, res) => {
  try {
    const invite = await loadDirectInvite(req.params.inviteId)
    assertParty(invite, req.user.id, 'callee')
    const accepted = await vedeeo.acceptInvite(invite.inviteId, req.user.id)
    const joinUrl = vedeeo.joinUrlForRole(accepted, 'guest', personName(req.user))
    if (!joinUrl) throw new vedeeo.VedeeoError('Vedeeo did not return a join link.', 502)
    res.json({
      inviteId: accepted.inviteId,
      status: accepted.status,
      joinUrl,
      callerName: accepted.callerName || invite.callerName || 'Someone',
    })
  } catch (err) {
    sendError(res, err, 'POST /video-calls/:id/accept')
  }
})

router.post('/:inviteId/decline', async (req, res) => {
  try {
    const invite = await loadDirectInvite(req.params.inviteId)
    assertParty(invite, req.user.id, 'callee')
    await vedeeo.declineInvite(invite.inviteId, req.user.id)
    res.json({ success: true })
  } catch (err) {
    sendError(res, err, 'POST /video-calls/:id/decline')
  }
})

router.post('/:inviteId/cancel', async (req, res) => {
  try {
    const invite = await loadDirectInvite(req.params.inviteId)
    assertParty(invite, req.user.id, 'caller')
    await vedeeo.cancelInvite(invite.inviteId, req.user.id)
    if (invite.roomId) await vedeeo.deleteRoom(invite.roomId)
    res.json({ success: true })
  } catch (err) {
    sendError(res, err, 'POST /video-calls/:id/cancel')
  }
})

router.post('/:inviteId/end', async (req, res) => {
  try {
    const invite = await loadDirectInvite(req.params.inviteId)
    assertParty(invite, req.user.id, 'either')
    if (invite.roomId) await vedeeo.deleteRoom(invite.roomId)
    try { await vedeeo.cancelInvite(invite.inviteId, req.user.id) } catch { /* already accepted or closed */ }
    res.json({ success: true })
  } catch (err) {
    sendError(res, err, 'POST /video-calls/:id/end')
  }
})

module.exports = router
