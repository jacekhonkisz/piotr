import {
  parseMetaActions,
  selectMetaPhoneClicks,
  extractMetaContactFromConversions,
  isPixelPhoneClickEvent,
  isPixelEmailClickEvent,
  enhanceCampaignsWithConversions,
  aggregateConversionMetrics,
} from '../../lib/meta-actions-parser';

jest.mock('../../lib/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

describe('Meta actions parser', () => {
  it('reports calls from ads as ad_calls (placed calls, not summed with broader subtypes)', () => {
    const parsed = parseMetaActions([
      { action_type: 'click_to_call_call_confirm', value: '7' },
      { action_type: 'click_to_call_native_call_placed', value: '6' },
      { action_type: 'click_to_call_native_20s_call_connect', value: '4' },
    ]);

    expect(parsed.ad_calls).toBe(6);
    expect(parsed.click_to_call).toBe(0);
  });

  it('ignores custom conversions (offsite_conversion.custom.<id>) for phone and e-mail', () => {
    const parsed = parseMetaActions([
      { action_type: 'offsite_conversion.custom.1470262077092668', value: '19' },
      { action_type: 'offsite_conversion.custom.2770488499782793', value: '5' },
      { action_type: 'click_to_call_call_confirm', value: '21' },
    ]);

    expect(parsed.click_to_call).toBe(0);
    expect(parsed.email_contacts).toBe(0);
    // call_confirm = confirmation-dialog clicks, not placed calls
    expect(parsed.ad_calls).toBe(0);
  });

  it('counts only placed calls, never confirmations or 20s/60s connects', () => {
    expect(
      selectMetaPhoneClicks(
        new Map([
          ['click_to_call_native_call_placed', 5],
          ['click_to_call_native_20s_call_connect', 3],
        ])
      )
    ).toBe(5);
    // Belmonte 23–29.11.2026: confirmations without a placed call are not calls
    expect(
      selectMetaPhoneClicks(
        new Map([
          ['click_to_call_call_confirm', 1],
          ['call_confirm_grouped', 1],
          ['click_to_call_native_20s_call_connect', 1],
        ])
      )
    ).toBe(0);
  });

  it('uses explicit client event mappings instead of global defaults', () => {
    const parsed = parseMetaActions(
      [
        { action_type: 'client.phone', value: '7' },
        { action_type: 'client.email', value: '3' },
        { action_type: 'client.step-one', value: '40' },
        { action_type: 'omni_search', value: '99' },
      ],
      [],
      'Mapped client',
      false,
      {
        meta: {
          click_to_call: ['client.phone'],
          email_contacts: ['client.email'],
          booking_step_1: ['client.step-one'],
        },
      }
    );

    expect(parsed.click_to_call).toBe(7);
    expect(parsed.email_contacts).toBe(3);
    expect(parsed.booking_step_1).toBe(40);
  });

  describe('pixel event matchers', () => {
    it.each([
      'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w numer telefonu',
      'offsite_conversion.fb_pixel_custom.pbm - klikniecie w numer telefonu',
    ])('phone: %s', (t) => expect(isPixelPhoneClickEvent(t)).toBe(true));

    it.each([
      'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w adres e-mail',
      'offsite_conversion.fb_pixel_custom.PBM - kliknięcie adres e-mail', // Lambert, no "w"
      'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w e-mail',
    ])('email: %s', (t) => expect(isPixelEmailClickEvent(t)).toBe(true));

    it.each([
      'offsite_conversion.fb_pixel_custom.PBM - formularz',
      'offsite_conversion.fb_pixel_custom.PBM - wysłanie formularza - kontakt',
      'offsite_conversion.fb_pixel_custom.PBM - kliknięcie ZOBACZ OFERTĘ WESELNĄ',
      'offsite_conversion.custom.1470262077092668',
      'click_to_call_native_call_placed',
    ])('neither phone nor email: %s', (t) => {
      expect(isPixelPhoneClickEvent(t)).toBe(false);
      expect(isPixelEmailClickEvent(t)).toBe(false);
    });
  });

  it('counts pixel phone/email from insights conversions[] (Lambert: e-mail without "w")', () => {
    const campaign = enhanceCampaignsWithConversions([
      {
        campaign_name: 'Lambert',
        actions: [
          { action_type: 'offsite_conversion.fb_pixel_custom', value: '40' },
          { action_type: 'click_to_call_native_call_placed', value: '16' },
        ],
        action_values: [],
        conversions: [
          { action_type: 'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w numer telefonu', value: '66' },
          { action_type: 'offsite_conversion.fb_pixel_custom.PBM - kliknięcie adres e-mail', value: '18' },
        ],
      },
    ])[0];

    expect(campaign.click_to_call).toBe(66);
    expect(campaign.email_contacts).toBe(18);
    expect(campaign.ad_calls).toBe(16);
  });

  it('keeps pixel phone clicks and call-ad calls as two separate totals', () => {
    const totals = aggregateConversionMetrics(
      enhanceCampaignsWithConversions([
        {
          campaign_name: 'Belmonte',
          actions: [
            { action_type: 'click_to_call_native_call_placed', value: '1' },
            { action_type: 'click_to_call_call_confirm', value: '2' },
          ],
          action_values: [],
          conversions: [
            { action_type: 'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w numer telefonu', value: '20' },
            { action_type: 'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w adres e-mail', value: '2' },
          ],
        },
      ])
    );

    expect(totals.click_to_call).toBe(20);
    expect(totals.ad_calls).toBe(1);
    expect(totals.email_contacts).toBe(2);
  });

  it('uses one account-level call-ad action type across campaigns', () => {
    // Arche Nałęczów regression: two campaigns report placed calls (6 + 5) and a
    // third only has the broader call_confirm subtype. Mixing subtypes per
    // campaign produced 12; Ads Manager (and the client) count 11.
    const totals = aggregateConversionMetrics(
      enhanceCampaignsWithConversions([
        {
          campaign_name: 'Senior',
          actions: [
            { action_type: 'click_to_call_native_call_placed', value: '6' },
            { action_type: 'click_to_call_call_confirm', value: '11' },
          ],
          action_values: [],
        },
        {
          campaign_name: 'Reset dla spiocha',
          actions: [
            { action_type: 'click_to_call_native_call_placed', value: '5' },
            { action_type: 'click_to_call_call_confirm', value: '11' },
          ],
          action_values: [],
        },
        {
          campaign_name: 'Sala optymizmu',
          actions: [{ action_type: 'click_to_call_call_confirm', value: '1' }],
          action_values: [],
        },
      ])
    );

    expect(totals.ad_calls).toBe(11);
  });

  it('extracts contact metrics directly from conversions[]', () => {
    const contact = extractMetaContactFromConversions([
      { action_type: 'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w numer telefonu', value: '4' },
      { action_type: 'offsite_conversion.fb_pixel_custom.PBM - kliknięcie w adres e-mail', value: '2' },
    ]);

    expect(contact.click_to_call).toBe(4);
    expect(contact.email_contacts).toBe(2);
  });
});
