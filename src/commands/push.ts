import { generateVapidKeys, type VapidKeys } from '../push/vapid'

const USAGE = 'usage: egirl push keygen'

/**
 * `egirl push keygen`: a fresh VAPID pair, as the .env line and the egirl.toml section that
 * configure it. Paste the same pair into every instance that should reach one browser
 * subscription. Needs no config, so it runs before one is loaded. Throws on a bad subcommand.
 */
export function runPush(args: string[], keys: VapidKeys = generateVapidKeys()): string[] {
  const [sub, ...rest] = args
  if (sub !== 'keygen' || rest.length > 0) throw new Error(USAGE)
  return [
    '# A shared Web Push (VAPID) keypair. Put the same pair in every instance that should',
    '# reach the same browser subscription. Changing it later drops existing subscriptions.',
    '',
    '# .env (or .env.<instance>): the private key, kept out of egirl.toml',
    `EGIRL_VAPID_PRIVATE_KEY=${keys.privateKey}`,
    '',
    '# egirl.toml',
    '[push]',
    `vapid_public_key = "${keys.publicKey}"`,
    'subject = "mailto:you@example.com"  # a contact push services can reach',
  ]
}
