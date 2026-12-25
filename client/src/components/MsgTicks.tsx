// WhatsApp-style ticks on sent texts and emails: ✓ sent · ✓✓ delivered (texts) · blue ✓✓ opened (emails).
import type { Message } from '../lib/domain';
import { fdt } from '../lib/format';

export function MsgTicks({ m }: { m: Message }) {
  if (m.direction !== 'out') return null;
  if (m.status === 'failed') return <span className="ticks fail" title={m.error ? `Not delivered: ${m.error}` : 'Not delivered'}> · ✕ Not delivered</span>;
  if (m.status === 'queued') return <span className="ticks" title="Waiting to send"> · ◷ Sending</span>;
  if (m.channel === 'email' && m.openedAt) return <span className="ticks seen" title={`Opened ${fdt(m.openedAt)}`}> · ✓✓ Opened</span>;
  if (m.channel === 'sms' && m.status === 'delivered') return <span className="ticks" title="Delivered to their phone"> · ✓✓ Delivered</span>;
  return <span className="ticks" title={m.channel === 'email' ? 'Sent. Shows Opened once they open it (when their email app loads images).' : 'Sent to the carrier'}> · ✓ Sent</span>;
}
