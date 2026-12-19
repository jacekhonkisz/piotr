import {
  getBelmontePotentialOfflineValue,
  getMicroConversionsForOfflineModel,
  offlineMicroPartsFromPlatformMetrics,
  offlineMicroPartsFromCampaigns
} from '@/lib/offline-reservation-estimate';

describe('Offline model (20% of phone + e-mail contacts x avg value), same for all hotels', () => {
  it('is zero when there were no phones or e-mails', () => {
    const micro = getMicroConversionsForOfflineModel('Hotel Belmonte Ustronie Morskie', {
      googleFormSubmits: 0, googleEmail: 0, googlePhone: 0, metaFormSubmits: 0, metaEmail: 0, metaPhone: 0
    });
    expect(micro).toBe(0);
    expect(getBelmontePotentialOfflineValue(3241.5, Math.round(micro * 0.2))).toBe(0);
  });

  it('21 phones -> 4 offline reservations x average value', () => {
    const micro = getMicroConversionsForOfflineModel('Hotel Belmonte Krynica-Zdrój', {
      googleFormSubmits: 0, googleEmail: 0, googlePhone: 0, metaFormSubmits: 0, metaEmail: 0, metaPhone: 21
    });
    expect(micro).toBe(21);
    expect(getBelmontePotentialOfflineValue(1000, Math.round(micro * 0.2))).toBe(4000);
  });

  it('counts Google + Meta contacts the same way as every other hotel', () => {
    const parts = { googleFormSubmits: 0, googleEmail: 5, googlePhone: 5, metaFormSubmits: 0, metaEmail: 1, metaPhone: 2 };
    expect(getMicroConversionsForOfflineModel('Hotel Belmonte', parts)).toBe(13);
    expect(getMicroConversionsForOfflineModel('Hotel Lambert', parts)).toBe(13);
  });

  it('Meta phone contacts = pixel phone clicks + calls from ads (Belmonte 07–13.12.2026)', () => {
    const parts = offlineMicroPartsFromPlatformMetrics(
      { click_to_call: 4, email_contacts: 1, ad_calls: 9 } as any,
      { click_to_call: 17, email_contacts: 2, ad_calls: 3 }
    );
    expect(parts.metaPhone).toBe(20);
    expect(parts.googlePhone).toBe(4); // Google click_to_call already includes call assets
    expect(getMicroConversionsForOfflineModel('Hotel Belmonte Krynica-Zdrój', parts)).toBe(27);

    const fromRows = offlineMicroPartsFromCampaigns([
      { platform: 'meta', click_to_call: 17, ad_calls: 3, email_contacts: 2 },
      { platform: 'google', click_to_call: 4, ad_calls: 9, email_contacts: 1 },
    ]);
    expect(fromRows.metaPhone).toBe(20);
    expect(fromRows.googlePhone).toBe(4);
  });
});
