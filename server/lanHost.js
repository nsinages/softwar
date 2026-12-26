// =============================================
// N Signage — host names the LAN servers answer to
//
// A web page on the internet can point its own domain at a private address (DNS rebinding) and then
// talk to a server on the visitor's network as if it were the same website. Such a request still
// carries the attacker's domain in its Host header, so only names that make sense on a local network
// are accepted: IP addresses, localhost, plain computer names, and *.local / *.lan / *.home.arpa.
// Another name can be allowed with NSIGNAGE_ALLOWED_HOSTS=signage.example.com,other.example.com
// =============================================
import net from 'node:net';

const allowed = () => String(process.env.NSIGNAGE_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

/** `host` as in a Host header: name or address, with or without a port. */
export function isLanHost(host) {
  let name;
  try { name = new URL(`http://${host}`).hostname.toLowerCase(); } catch { return false; }
  if (net.isIP(name.replace(/^\[|\]$/g, ''))) return true;
  return !name.includes('.') || /\.(local|lan|home\.arpa)$/.test(name) || allowed().includes(name);
}
