// Meta (Facebook/Instagram) lead mapping: business forms use work_phone_number / work_email, and the line comes from the form.
import { describe, expect, it } from 'vitest';
import { metaLeadNote, metaLeadToLead, metaLine } from '../src/integrations/webhooks.js';

describe('Meta lead mapping', () => {
  it('reads work phone and work email from business forms and picks the line from the form', () => {
    const l = metaLeadToLead({ field_data: [
      { name: 'full_name', values: ['Roulio Lundy'] },
      { name: 'work_phone_number', values: ['+16124030183'] },
      { name: 'work_email', values: ['r@example.com'] },
      { name: 'select_primary_coverage_need?', values: ['general_liability'] },
      { name: 'describe_the_nature_of_your_work', values: ['Auto body technician'] },
    ] }, 'Electrician Insurance Form');
    expect(l).toMatchObject({ firstName: 'Roulio', lastName: 'Lundy', phone: '+16124030183', email: 'r@example.com', line: 'General Liability' });
    expect(Object.keys(l.extra ?? {})).toContain('describe_the_nature_of_your_work');
  });

  it('maps personal forms by name and coverage answer', () => {
    expect(metaLine('', 'Home Insurance Form (v1)')).toBe('Home');
    expect(metaLine('renters', 'Lead form - Personal')).toBe('Renters');
    expect(metaLine('', 'Life Insurance Form')).toBe('Life');
    expect(metaLine('', 'Auto Insurance')).toBe('Auto');
    expect(metaLine('', 'Restaurant Insurance Form')).toBe('General Liability');
  });

  it('notes the form, campaign and Meta lead ID', () => {
    const n = metaLeadNote({ campaign_name: 'Lead Ad - Electricians', ad_name: 'Static', platform: 'fb' }, 'Electrician Insurance Form', '123');
    expect(n).toContain('form: Electrician Insurance Form');
    expect(n).toContain('Campaign: Lead Ad - Electricians');
    expect(n).toContain('Meta lead ID: 123');
  });
});
