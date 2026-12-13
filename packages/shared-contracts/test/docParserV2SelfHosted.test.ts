import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOC_PARSER_V2_SETTINGS,
  docParserV2SaveSchema,
  docParserV2ViewSchema,
  nativeOcrCapabilitySchema,
} from '../src/contracts/research';

describe('MinerU v2 self_hosted & nativeOcrCapability contracts', () => {
  it('accepts self_hosted mode with sanitized http/https baseUrl and optional Bearer token sentinel', () => {
    const parsed = docParserV2SaveSchema.parse({
      version: 2,
      expectedRevision: 'absent',
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      mode: 'self_hosted',
      selfHosted: {
        baseUrl: ' http://192.168.1.50:8000/ ',
        authToken: '  my-bearer-token  ',
      },
    });
    expect(parsed.mode).toBe('self_hosted');
    expect(parsed.selfHosted).toEqual({
      baseUrl: 'http://192.168.1.50:8000',
      authToken: 'my-bearer-token',
    });

    const cleared = docParserV2SaveSchema.parse({
      version: 2,
      expectedRevision: 'absent',
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      mode: 'self_hosted',
      selfHosted: {
        baseUrl: '',
        authToken: null,
      },
    });
    expect(cleared.selfHosted).toEqual({ baseUrl: '', authToken: null });
  });

  it('rejects selfHosted.baseUrl with non-HTTP scheme, credentials, query, fragment, or control chars', () => {
    const badUrls = [
      'ftp://192.168.1.50:8000',
      'file:///etc/passwd',
      'http://user:pass@192.168.1.50:8000',
      'https://192.168.1.50:8000#frag',
      'https://192.168.1.50:8000?token=1',
      'http://192.168.1.50:8000\nX-Inject: 1',
      'http://169.254.169.254',
      'http://169.254.169.254:80/latest/meta-data',
      'http://[::ffff:169.254.169.254]:8000',
      'http://[fe80::1]:8000',
      'http://metadata.google.internal',
      'https://metadata.goog',
      'not-a-url',
    ];
    for (const baseUrl of badUrls) {
      expect(
        docParserV2SaveSchema.safeParse({
          version: 2,
          expectedRevision: 'absent',
          ...DEFAULT_DOC_PARSER_V2_SETTINGS,
          mode: 'self_hosted',
          selfHosted: { baseUrl },
        }).success,
      ).toBe(false);
    }
  });

  it('enforces view redaction (rejects plaintext authToken on view) and validates nativeOcrCapability', () => {
    const validView = docParserV2ViewSchema.parse({
      version: 2,
      revision: 'absent',
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      mode: 'self_hosted',
      onlineApiKey: '',
      onlineApiKeySet: false,
      selfHosted: {
        baseUrl: 'http://192.168.1.50:8000',
        hasAuthToken: true,
        authTokenMask: '••••••••',
      },
      keyProtection: 'available',
      readiness: 'ready',
      nativeOcrCapability: {
        status: 'missing_lang_pack',
        backend: 'linux-tesseract',
        platform: 'linux',
        availableLanguages: ['eng'],
        missingLanguages: ['chi_sim'],
        installHint: 'sudo apt install tesseract-ocr-chi-sim',
      },
    });
    expect(validView.selfHosted?.hasAuthToken).toBe(true);
    expect(validView.nativeOcrCapability?.status).toBe('missing_lang_pack');

    // Strict object rejects any plaintext authToken field on the view DTO.
    expect(
      docParserV2ViewSchema.safeParse({
        ...validView,
        selfHosted: {
          baseUrl: 'http://192.168.1.50:8000',
          hasAuthToken: true,
          authToken: 'raw-secret',
        },
      }).success,
    ).toBe(false);

    expect(
      nativeOcrCapabilitySchema.safeParse({
        status: 'ready',
        backend: 'macos-vision',
        platform: 'darwin',
        availableLanguages: ['zh-Hans', 'en-US'],
      }).success,
    ).toBe(true);
  });
});
