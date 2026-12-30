import type { Message } from '../lib/domain';

/** Pictures and files a customer texted in (MMS). Pictures show as thumbnails; tap to open full size. */
export function Attachments({ m }: { m: Pick<Message, 'attachments'> }) {
  if (!m.attachments?.length) return null;
  return (
    <span className="mms">
      {m.attachments.map((a, i) => (/^image\//i.test(a.type)
        ? <a key={i} href={a.url} target="_blank" rel="noreferrer" title="Open picture"><img src={a.url} alt={`Picture ${i + 1}`} loading="lazy" /></a>
        : <a key={i} href={a.url} target="_blank" rel="noreferrer" className="mms-file">📎 {label(a.type)} {m.attachments!.length > 1 ? i + 1 : ''}</a>))}
    </span>
  );
}

function label(type: string) {
  if (/pdf/i.test(type)) return 'PDF';
  if (/^video\//i.test(type)) return 'Video';
  if (/^audio\//i.test(type)) return 'Audio';
  if (/vcard|vcf/i.test(type)) return 'Contact card';
  return 'Attachment';
}
