import { db, sendError, BookingError, loadCatalogue } from './_lib/booking.js'
import { DEFAULT_CATEGORIES } from '../src/catalogue.js'
import { CONSULT_FORMS, formKeyForServices, cleanAnswers, missingRequired } from '../src/consultForms.js'

// The consultation form page for one booking, opened from the secret link in the client's email.
// GET  ?t=<token>            → the form, the client's first name and the booking time (no other details)
// POST { t, answers }        → saves the answers once
export default async function handler(req, res) {
  try {
    const token = String((req.method === 'GET' ? req.query?.t : req.body?.t) || '')
    if (!/^[0-9a-f]{32}$/.test(token)) throw new BookingError('This form link is not valid.', 404)
    const sb = db()
    await loadCatalogue()
    const { data: appt, error } = await sb.from('appointments')
      .select('id, client_id, start_time, location_id, status, clients(first_name, last_name), appointment_services(service_name, sort_order)')
      .eq('consult_token', token).maybeSingle()
    if (error) throw error
    if (!appt || appt.status === 'cancelled') throw new BookingError('This form link is not valid, or the booking was cancelled.', 404)
    const formKey = formKeyForServices((appt.appointment_services || []).map(s => s.service_name), DEFAULT_CATEGORIES)
    const { data: existing } = await sb.from('consult_responses').select('id').eq('appointment_id', appt.id).maybeSingle()

    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      return res.status(200).json({
        formKey, form: CONSULT_FORMS[formKey], done: !!existing,
        firstName: appt.clients?.first_name || '',
        fullName: [appt.clients?.first_name, appt.clients?.last_name].filter(Boolean).join(' '),
        start: appt.start_time, locationId: appt.location_id,
        treatment: (appt.appointment_services || []).filter(s => !s.service_name.startsWith('Add-on: ')).map(s => s.service_name).join(', '),
      })
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
    if (existing) throw new BookingError("We've already received this form — thank you. If something has changed, please let us know when you arrive.", 409)
    const answers = cleanAnswers(formKey, req.body?.answers)
    if (!answers) throw new BookingError('Please fill in the form.')
    const missing = missingRequired(formKey, answers)
    if (missing.length) throw new BookingError(`Please complete: ${missing.join('; ')}`)
    const { error: insErr } = await sb.from('consult_responses').insert({ appointment_id: appt.id, client_id: appt.client_id, form_key: formKey, answers })
    if (insErr) {
      if (insErr.code === '23505') throw new BookingError("We've already received this form — thank you.", 409)
      throw insErr
    }
    res.status(200).json({ ok: true })
  } catch (err) {
    sendError(res, err)
  }
}
