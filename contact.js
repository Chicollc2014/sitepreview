// Cloudflare Pages Function: handles POST /api/contact
// Replaces Netlify Forms. Verifies Turnstile, then emails the lead via Cloudflare Email Service.
//
// Required environment variables (Pages > Settings > Variables and Secrets):
//   CF_ACCOUNT_ID         your Cloudflare account ID
//   CF_EMAIL_TOKEN        API token with Account > Email Sending > Edit   (secret)
//   CONTACT_FROM_EMAIL    sender on your onboarded domain, e.g. forms@mail.chicollc.com
//   RECIPIENT_EMAIL       verified destination address, e.g. Office@chicollc.com
//   TURNSTILE_SECRET_KEY  Turnstile widget secret key                       (secret)

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const field = (fd, key) => (fd.get(key) || '').toString().trim();

export async function onRequestPost({ request, env }) {
  try {
    const fd = await request.formData();

    // Bot traps: filled honeypot, or form submitted < 3s after page load.
    // Pretend success so bots learn nothing; send nothing.
    const startedAt = parseInt(fd.get('_timestamp'), 10);
    if (fd.get('website') || (startedAt && Date.now() - startedAt < 3000)) {
      return json({ success: true });
    }

    const name = field(fd, 'name');
    const phone = field(fd, 'phone');
    const email = field(fd, 'email');
    const zip = field(fd, 'zip');
    const contactMethod = field(fd, 'contact_method');
    const service = field(fd, 'service');
    const message = field(fd, 'message');
    // Strip line breaks so a visitor can never inject email headers via the subject.
    const subject = field(fd, 'subject').replace(/[\r\n]+/g, ' ').slice(0, 200) || 'NEW WEBSITE LEAD';

    if (!name) {
      return json({ error: 'Please enter your name.' }, 400);
    }
    if (!phone && !email) {
      return json({ error: 'Please provide a phone number or an email address.' }, 400);
    }
    if (contactMethod && !['phone', 'email'].includes(contactMethod)) {
      return json({ error: 'Please choose phone or email.' }, 400);
    }
    if (contactMethod === 'phone' && !phone) {
      return json({ error: 'Please enter your phone number.' }, 400);
    }
    if (contactMethod === 'email' && !email) {
      return json({ error: 'Please enter your email address.' }, 400);
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({ error: 'Please enter a valid email address.' }, 400);
    }
    if (phone && (contactMethod === 'phone' || !email) && (!/^[+0-9(). -]+$/.test(phone) || !/^(?:1)?[0-9]{10}$/.test(phone.replace(/[^0-9]/g, '')))) {
      return json({ error: 'Enter a 10-digit phone number with area code.' }, 400);
    }
    if ((zip || contactMethod) && !/^[0-9]{5}$/.test(zip)) {
      return json({ error: 'Please enter a valid 5-digit job ZIP code.' }, 400);
    }
    if (name.length > 200 || phone.length > 50 || email.length > 320 || service.length > 200 || message.length > 10000) {
      return json({ error: 'One or more fields are too long.' }, 400);
    }

    // Turnstile is verified server-side; a browser-only check stops nothing.
    const token = field(fd, 'cf-turnstile-response');
    const check = token
      ? await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            secret: env.TURNSTILE_SECRET_KEY,
            response: token,
            remoteip: request.headers.get('CF-Connecting-IP') || undefined,
          }),
        })
          .then((r) => r.json())
          .catch(() => null)
      : null;

    if (!check?.success) {
      return json({ error: 'The spam check failed. Please reload the page and try again.' }, 400);
    }

    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/email/sending/send`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.CF_EMAIL_TOKEN}`,
        },
        body: JSON.stringify({
          from: { address: env.CONTACT_FROM_EMAIL, name: 'Chico Website' },
          to: env.RECIPIENT_EMAIL,
          ...(email ? { reply_to: email } : {}), // visitor goes in reply_to only, never from/to
          subject,
          // Plain text on purpose: the content is typed by a stranger.
          text:
            `Name: ${name}\n` +
            `Phone: ${phone || 'Not provided'}\n` +
            `Email: ${email || 'Not provided'}\n` +
            (zip ? `Job ZIP: ${zip}\n` : '') +
            `Service: ${service || 'Not specified'}\n\n` +
            `${message || '(no details provided)'}`,
        }),
      }
    );

    // A bounce can still come back as HTTP 200 with success:true, so check the recipient list too.
    const data = await response.json().catch(() => null);
    const accepted = [...(data?.result?.delivered ?? []), ...(data?.result?.queued ?? [])];

    if (!response.ok || !data?.success || accepted.length === 0) {
      console.error('Email Service error:', response.status, JSON.stringify(data));
      return json({ error: 'Failed to send message. Please try again later.' }, 500);
    }

    return json({ success: true });
  } catch (err) {
    console.error('Contact form error:', err);
    return json({ error: 'Something went wrong. Please try again later.' }, 500);
  }
}
