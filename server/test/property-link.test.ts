import { describe, expect, it } from 'vitest';
import { findPropertyUrl, isListing } from '../src/routes/propertyLink.js';

const res = (body: string, ok = true) => ({ ok, status: ok ? 200 : 403, text: async () => body }) as Response;

describe('property links', () => {
  it('builds the realtor.com listing link from its address search', async () => {
    const f = async (u: string) => u.includes('moveaws')
      ? res(JSON.stringify({ autocomplete: [{ mpr_id: '8946317212', line: '634 Meier Ln', city: 'Onalaska', state_code: 'WI', postal_code: '54650' }] }))
      : res('', false);
    expect(await findPropertyUrl('realtor', '634 Meier Ln, Onalaska, WI 54650', f as typeof fetch))
      .toBe('https://www.realtor.com/realestateandhomes-detail/634-Meier-Ln_Onalaska_WI_54650_M89463-17212');
  });
  it('uses Redfin search, and falls back to a web search result', async () => {
    const f1 = async () => res('{}&&' + JSON.stringify({ payload: { exactMatch: { url: '/WI/Onalaska/634-Meier-Ln-54650/home/12345' } } }));
    expect(await findPropertyUrl('redfin', 'a1 x', f1 as typeof fetch)).toBe('https://www.redfin.com/WI/Onalaska/634-Meier-Ln-54650/home/12345');
    const f2 = async (u: string) => u.includes('duckduckgo')
      ? res('<a href="//duckduckgo.com/l/?uddg=' + encodeURIComponent('https://www.redfin.com/WI/X/home/999') + '&rut=1">x</a>')
      : res('', false);
    expect(await findPropertyUrl('redfin', 'a2 y', f2 as typeof fetch)).toBe('https://www.redfin.com/WI/X/home/999');
    expect(await findPropertyUrl('redfin', 'a3 z', (async () => res('', false)) as typeof fetch)).toBeNull();
  });
  it('accepts only listing pages', () => {
    expect(isListing('redfin', 'https://www.redfin.com/')).toBe(false);
    expect(isListing('realtor', 'https://evil.com/realestateandhomes-detail/x')).toBe(false);
  });
});
