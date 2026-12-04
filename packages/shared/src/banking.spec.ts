import { d } from './money';
import { callbackUrlProblems, darajaTimestamp, maskMsisdn, msisdn, parseDarajaTime, readB2cResult, readC2bConfirmation, securityCredentialLooksEncrypted, statementFromMovements, wholeShillings } from './banking';

describe('banking adapters', () => {
  it('normalises Kenyan mobile numbers for Daraja', () => {
    expect(msisdn('0712 345 678')).toBe('254712345678');
    expect(msisdn('+254-110-345678')).toBe('254110345678');
    expect(msisdn('254712345678')).toBe('254712345678');
    expect(msisdn('712345678')).toBe('254712345678');
    expect(msisdn('0812345678')).toBeNull();
    expect(msisdn('1234')).toBeNull();
    expect(maskMsisdn('254712345678')).toBe('2547••••5678');
  });

  it('formats and reads Daraja timestamps in East Africa Time', () => {
    expect(darajaTimestamp(new Date('2026-12-02T21:30:05Z'))).toBe('20261203003005');
    expect(parseDarajaTime('20261203003005')).toBe('2026-12-02T21:30:05.000Z');
    expect(parseDarajaTime('2026-12-03')).toBeNull();
  });

  it('pays whole shillings only', () => {
    expect(wholeShillings('1500.00')).toBe(1500);
    expect(wholeShillings('1500.50')).toBeNull();
    expect(wholeShillings('0')).toBeNull();
  });

  it('reads B2C results, paid and failed', () => {
    const paid = readB2cResult({
      Result: {
        ResultType: 0, ResultCode: 0, ResultDesc: 'The service request is processed successfully.', OriginatorConversationID: 'oc-1', ConversationID: 'AG_1', TransactionID: 'SL21ABC123',
        ResultParameters: { ResultParameter: [{ Key: 'TransactionAmount', Value: 1500 }, { Key: 'TransactionReceipt', Value: 'SL21ABC123' }, { Key: 'ReceiverPartyPublicName', Value: '254712345678 - Jane W' }, { Key: 'TransactionCompletedDateTime', Value: '02.12.2026 14:05:09' }] },
      },
    });
    expect(paid).toEqual({ conversationId: 'AG_1', originatorConversationId: 'oc-1', status: 'PAID', receipt: 'SL21ABC123', amount: '1500.00', completedAt: '2026-12-02T11:05:09.000Z', receiver: '254712345678 - Jane W', reason: null });
    const failed = readB2cResult({ Result: { ResultCode: 2001, ResultDesc: 'The initiator information is invalid.', ConversationID: 'AG_2', OriginatorConversationID: 'oc-2' } });
    expect(failed).toMatchObject({ status: 'FAILED', receipt: null, reason: 'The initiator information is invalid. (code 2001)' });
    expect(readB2cResult({})).toBeNull();
  });

  it('validates C2B confirmations and keeps only a masked number', () => {
    const r = readC2bConfirmation({ TransactionType: 'Pay Bill', TransID: 'sl2abc1234', TransTime: '20261202101500', TransAmount: '2500.00', BusinessShortCode: '600984', BillRefNumber: 'NBO-INV-1', MSISDN: '254712345678', FirstName: 'Jane', LastName: 'Wanjiru' });
    expect(r).toEqual({ ok: true, payment: { transId: 'SL2ABC1234', paidAt: '2026-12-02T07:15:00.000Z', amount: '2500.00', shortCode: '600984', billRef: 'NBO-INV-1', msisdnMasked: '2547••••5678', payerName: 'Jane Wanjiru', transactionType: 'Pay Bill' } });
    expect(readC2bConfirmation({ TransID: 'X1', TransTime: '20261202101500', TransAmount: '1', BusinessShortCode: '600984' })).toEqual({ ok: false, reason: 'TransID is missing or malformed' });
    expect(readC2bConfirmation({ TransID: 'SL2ABC1234', TransTime: '20261202101500', TransAmount: '-5', BusinessShortCode: '600984' })).toMatchObject({ ok: false });
    // A hashed MSISDN is not kept at all.
    const h = readC2bConfirmation({ TransID: 'SL2ABC1235', TransTime: '20261202101500', TransAmount: 10, BusinessShortCode: 600984, MSISDN: 'a1b2c3d4e5f6' });
    expect(h).toMatchObject({ ok: true, payment: { msisdnMasked: null, amount: '10.00' } });
  });

  it('adds up a statement built from movements', () => {
    const s = statementFromMovements(d('1000'), [{ date: '2026-12-01', amount: d('-300') }, { date: '2026-12-01', amount: d('50') }]);
    expect([s.closing.toFixed(2), s.totalIn.toFixed(2), s.totalOut.toFixed(2)]).toEqual(['750.00', '50.00', '300.00']);
  });
});

describe('M-PESA go-live checks', () => {
  it('accepts a public HTTPS callback address and lists what is wrong with others', () => {
    expect(callbackUrlProblems('https://fin.hospital.co.ke/api/v1', 'PRODUCTION')).toEqual([]);
    expect(callbackUrlProblems('http://localhost:4000/api/v1', 'SANDBOX')).toEqual([]);
    expect(callbackUrlProblems(undefined, 'SANDBOX')[0]).toMatch(/not set/);
    expect(callbackUrlProblems('not a url', 'PRODUCTION')[0]).toMatch(/not a valid address/);
    const local = callbackUrlProblems('http://192.168.1.20:4000/api/v1', 'PRODUCTION');
    expect(local).toHaveLength(2);
    expect(local[0]).toMatch(/only to HTTPS/);
    expect(local[1]).toMatch(/192\.168\.1\.20 cannot be reached/);
    expect(callbackUrlProblems('https://mpesa-api.hospital.co.ke/api/v1', 'SANDBOX')).toEqual(['Safaricom refuses callback addresses containing "mpesa"; PUBLIC_API_URL has it']);
    expect(callbackUrlProblems('https://fin.hospital.co.ke/SQL/api', 'PRODUCTION')[0]).toMatch(/"sql"/);
  });

  it('tells an encrypted security credential from a plain password', () => {
    expect(securityCredentialLooksEncrypted(Buffer.alloc(256, 7).toString('base64'))).toBe(true);
    expect(securityCredentialLooksEncrypted(Buffer.alloc(512, 7).toString('base64'))).toBe(true);
    expect(securityCredentialLooksEncrypted('Safaricom999!')).toBe(false);
    expect(securityCredentialLooksEncrypted(Buffer.alloc(100, 7).toString('base64'))).toBe(false);
    expect(securityCredentialLooksEncrypted('')).toBe(false);
  });
});
