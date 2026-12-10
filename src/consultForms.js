// Consultation forms (copied from Zenoti, Dec 2026). Shared by the form page (browser)
// and the API (server). Each booking gets ONE form, chosen from its treatments.
// Field types: text, textarea, single (pick one), multi (tick any), note (just text), consent.

const ENERGY = ['Calm', 'Anxious', 'Overwhelmed', 'Flat / low', 'Scattered', 'Not sure']
const DRINKS = ['Cacao Collagen Latte', 'Maple Vanilla Matcha', 'Ayurvedic Honey Chai', 'Hibiscus Lemon Myrtle Iced Tea', 'Serenity Herbal Tea', 'Sparkling Water', 'Still Water', 'Organic Red Wine', 'Organic Prosecco', 'None']
const MILK = ['Soy', 'Oat', 'Almond', 'Skim', 'None']
const HEARD = ['Walked past', 'Google', 'Instagram', 'TikTok', 'Facebook', 'Friend referral', 'Staff member referral', 'Previous client', 'Other']
const SCALP = ['None', 'Dandruff', 'Hair loss / thinning', 'Oily scalp', 'Psoriasis']
const RECEIVE = ['Relaxation', 'Stress relief', 'Muscle tension relief', 'Pain / discomfort relief', 'Recovery from physical injury', 'General wellbeing']
const PRESSURE5 = ['Light', 'Light / Medium', 'Medium', 'Medium / Firm', 'Firm']

const name = { id: 'name', type: 'text', label: 'Your name', required: true }
const pregnant = (note) => [
  { id: 'pregnant', type: 'text', label: 'Are you currently pregnant or postpartum? If pregnant, please let us know which trimester you are in. If this does not apply to you, please leave blank.' },
  { id: 'pregnant_note', type: 'note', label: note || 'For the safety of both Mum and Bub, we cannot perform certain services during the 3rd trimester or with pregnancy complications.' },
]
const chemo = [
  { id: 'chemo', type: 'text', label: 'Are you currently undergoing, or have you recently undergone, chemotherapy or radiation therapy? If no, leave blank.' },
  { id: 'chemo_note', type: 'note', label: 'We ask this question for your health and safety.' },
]
const after = [
  { id: 'drinks', type: 'multi', label: "We'd love to have something ready for you after your treatment. Please choose from below.", options: DRINKS },
  { id: 'milk', type: 'single', label: 'Milk preference (if applicable)', options: MILK },
  { id: 'feeling', type: 'text', label: 'If you could leave feeling one way, what would that be?' },
  { id: 'anything', type: 'textarea', label: 'Is there anything else you feel would be helpful for us to know before your treatment?' },
  { id: 'heard', type: 'single', label: 'How did you hear about us?', options: HEARD },
  { id: 'heard_other', type: 'text', label: 'If other, please tell us', showIf: ['heard', 'Other'] },
]
const THANKS = "Thank you for filling out your consultation form! We're excited to personalise your experience. At Vihara Head Spa, self-care is our focus, and we can't wait to help you relax and rejuvenate. See you soon for a truly special moment of relaxation."

export const CONSULT_FORMS = {
  consult: {
    title: 'Consultation Form',
    fields: [
      name,
      { id: 'hair_type', type: 'single', label: 'What is your hair type?', options: ['Thick', 'Medium', 'Thin', 'Hair extensions'] },
      { id: 'scalp', type: 'multi', label: 'Any scalp conditions or concerns? (tick any that apply)', options: SCALP },
      { id: 'allergies', type: 'textarea', label: 'Any allergies? Please specify.' },
      { id: 'pressure', type: 'single', label: 'Massage pressure preference', options: ['Light', 'Medium', 'Medium / Firm', 'Firm'] },
      { id: 'energy', type: 'single', label: 'How has your energy been feeling lately?', options: ENERGY },
      { id: 'injuries', type: 'textarea', label: 'Any injuries we should know about? If no, please leave blank.' },
      ...pregnant(), ...chemo, ...after,
    ],
    thanks: THANKS,
  },
  massage_headspa: {
    title: 'Massage & Head Spa Consultation',
    fields: [
      name,
      { id: 'scalp', type: 'multi', label: 'Any scalp conditions or concerns? (tick any that apply)', options: SCALP },
      { id: 'allergies', type: 'textarea', label: 'Any allergies? Please specify.' },
      { id: 'receive', type: 'single', label: 'What would you most like to receive from your massage today?', options: RECEIVE },
      { id: 'injuries', type: 'textarea', label: 'Do you currently have any injuries, pain, areas of inflammation or physical limitations?' },
      { id: 'pressure', type: 'single', label: 'Massage pressure preference', options: PRESSURE5 },
      { id: 'energy', type: 'single', label: 'How has your energy been feeling lately?', options: ENERGY },
      ...pregnant(), ...chemo, ...after,
    ],
    thanks: THANKS,
  },
  massage: {
    title: 'Massage Consultation',
    fields: [
      name,
      { id: 'massage_before', type: 'single', label: 'Have you received a professional massage before?', options: ['Yes', 'No'] },
      { id: 'receive', type: 'single', label: 'What would you most like to receive from your massage today?', options: RECEIVE },
      { id: 'injuries', type: 'textarea', label: 'Do you currently have any injuries, pain, areas of inflammation or physical limitations?' },
      { id: 'pressure', type: 'single', label: 'Massage pressure preference', options: PRESSURE5 },
      { id: 'energy', type: 'single', label: 'How has your energy been feeling lately?', options: ENERGY },
      ...pregnant(), ...chemo, ...after,
    ],
    thanks: THANKS,
  },
  waterless: {
    title: 'Consultation Form',
    fields: [
      name,
      { id: 'sensitive', type: 'single', label: 'Are you sensitive to any essential oils or products?', options: ['Yes', 'No'] },
      { id: 'sensitive_detail', type: 'textarea', label: 'If yes, please specify', showIf: ['sensitive', 'Yes'] },
      { id: 'pressure', type: 'single', label: 'Massage pressure preference', options: ['Light', 'Medium', 'Firm'] },
      { id: 'energy', type: 'single', label: 'How has your energy been feeling lately?', options: ENERGY },
      { id: 'pregnant', type: 'text', label: 'Are you pregnant? If so, what trimester? If no, please leave blank.' },
      { id: 'pregnant_note', type: 'note', label: "We ask this so our therapists can make sure you're as comfortable as possible and add extra support if needed." },
      ...chemo,
      ...after.filter(f => f.id !== 'anything'),
    ],
    thanks: THANKS,
  },
  reiki: {
    title: 'Reiki Consultation',
    fields: [
      name,
      { id: 'sensitive', type: 'single', label: 'Are you sensitive to any essential oils or products?', options: ['Yes', 'No'] },
      { id: 'pregnant', type: 'text', label: 'Are you pregnant? If so, what trimester?' },
      { id: 'pregnant_note', type: 'note', label: "We ask this so our therapists can make sure you're as comfortable as possible and add extra support if needed." },
      { id: 'mental_health', type: 'single', label: 'Are you currently under the care of a psychologist, psychiatrist or GP for mental health support? Leave blank if no.', options: ['Yes', 'No'] },
      { id: 'energy', type: 'single', label: 'How has your energy been feeling lately?', options: ENERGY },
      { id: 'sleep', type: 'single', label: 'Do you struggle with sleep?', options: ['Yes', 'No'] },
      { id: 'energy_work', type: 'single', label: 'How would you describe your relationship with energy work?', options: ["I'm new and curious", "I've experienced it before", 'I feel very connected to it'] },
      { id: 'intention', type: 'text', label: 'Is there an intention you would like to bring to your session today?' },
      { id: 'feeling', type: 'text', label: 'If you could leave feeling one way, what would that be?' },
      { id: 'consent', type: 'consent', label: 'I understand that reiki is not a substitute for medical treatment, and I consent to gentle touch during my treatment.', required: true },
    ],
    thanks: "Thank you for filling out your consultation form. We look forward to sharing this session with you.",
  },
  postpartum: {
    title: 'Postpartum Consultation',
    fields: [
      name,
      { id: 'scalp', type: 'textarea', label: 'Any scalp conditions or concerns? If so, please write below, or leave blank if none.' },
      { id: 'oils', type: 'textarea', label: 'Do you have any sensitivities to essential oils? Leave blank if none.' },
      { id: 'injuries', type: 'textarea', label: 'Any injuries we should know about? Leave blank if none.' },
      { id: 'pressure', type: 'single', label: 'Massage pressure preference', options: ['Light', 'Medium', 'Firm'] },
      { id: 'allergies', type: 'textarea', label: 'Do you have any allergies? Leave blank if none.' },
      { id: 'weeks_postpartum', type: 'text', label: 'How many weeks postpartum are you? Leave blank if unsure.' },
      { id: 'baby', type: 'single', label: 'How would you prefer your baby to be held throughout the treatment?', options: [
        "I'd like to have physical contact with my baby the whole time",
        "I'd like to hold my own baby for most of the treatment, with moments of them in the pram or being held by a therapist",
        "I'd like to relax as much as possible, so please hold and settle them as much as possible (they will always be in the room or the next room, close enough to hear them)",
        "I haven't brought my baby to the treatment today",
        'Other',
      ] },
      { id: 'goal', type: 'textarea', label: 'What is your goal for this treatment?' },
      ...chemo,
      { id: 'drinks', type: 'single', label: "We'd love to have something ready for you after your treatment. What's your drink of choice?", options: DRINKS },
      { id: 'milk', type: 'single', label: 'Milk preference', options: ['Almond', 'Skim cows milk', 'Oat', 'Soy', 'None'] },
      { id: 'heard', type: 'single', label: 'How did you hear about us?', options: HEARD },
      { id: 'heard_other', type: 'text', label: 'If other, please tell us', showIf: ['heard', 'Other'] },
    ],
    thanks: "Thank you for filling out your consultation form! We're excited to personalise your postpartum experience. At Vihara Head Spa, self-care is our focus, and we can't wait to help you relax and rejuvenate.",
  },
}

// Which form each treatment gets (by treatment id). New treatments added in Setup fall back
// to their section's form, then to the head spa Consultation Form.
const BY_SERVICE = {
  s1: 'consult', s2: 'consult', s3: 'consult', s4: 'consult', s5: 'consult', s13: 'consult', s14: 'consult',
  cs1: 'consult', cs2: 'consult', cs3: 'consult',
  s17: 'massage_headspa', s18: 'massage_headspa', s19: 'massage_headspa',
  s20: 'massage', s21: 'massage', s22: 'massage', s23: 'massage', s24: 'massage',
  s8: 'waterless', s9: 'waterless', s10: 'waterless', s11: 'waterless', cs4: 'waterless', cs5: 'waterless',
  s6: 'reiki', s7: 'reiki',
  s15: 'postpartum',
}
const BY_CATEGORY_NAME = [
  [/head spa & massage/i, 'massage_headspa'], [/massage/i, 'massage'], [/sensory/i, 'waterless'],
  [/reiki/i, 'reiki'], [/postpartum|pregnan/i, 'consult'],
]
// If a booking has more than one treatment, the most specific form wins
const PRIORITY = ['postpartum', 'reiki', 'massage_headspa', 'massage', 'consult', 'waterless']

export function formKeyForServices(serviceNames, categories) {
  const keys = []
  for (const raw of serviceNames || []) {
    if (!raw || raw.startsWith('Add-on: ')) continue
    for (const cat of categories || []) {
      const s = cat.services.find(x => x.name === raw)
      if (!s) continue
      keys.push(s.consultForm || BY_SERVICE[s.id] || BY_CATEGORY_NAME.find(([re]) => re.test(cat.name))?.[1] || 'consult')
    }
  }
  return PRIORITY.find(k => keys.includes(k)) || 'consult'
}

// Keep only known answers, trimmed to sensible lengths
export function cleanAnswers(formKey, raw) {
  const form = CONSULT_FORMS[formKey]
  if (!form || !raw || typeof raw !== 'object') return null
  const out = {}
  for (const f of form.fields) {
    if (f.type === 'note') continue
    let v = raw[f.id]
    if (f.type === 'multi') v = Array.isArray(v) ? v.filter(x => f.options.includes(x)) : []
    else if (f.type === 'single') v = f.options.includes(v) ? v : ''
    else if (f.type === 'consent') v = v === true
    else v = typeof v === 'string' ? v.trim().slice(0, f.type === 'textarea' ? 2000 : 300) : ''
    out[f.id] = v
  }
  return out
}

export function missingRequired(formKey, answers) {
  const form = CONSULT_FORMS[formKey]
  return form.fields.filter(f => f.required && (f.type === 'consent' ? answers[f.id] !== true : !answers[f.id])).map(f => f.label)
}
