import { beforeEach, describe, expect, it } from 'vitest';
import { handleMessage, isExtensionPage } from '../background/messages.js';
import { installChromeMock, MOCK_EXTENSION_ID } from './chrome-mock.js';

const EXTENSION_SENDER = { id: MOCK_EXTENSION_ID, url: `chrome-extension://${MOCK_EXTENSION_ID}/ui/options.html` };
const WEB_SENDER = { url: 'https://example.com/page' };

beforeEach(() => {
  installChromeMock();
});

describe('isExtensionPage', () => {
  it('accepts pages served by this extension and rejects web pages', () => {
    expect(isExtensionPage(EXTENSION_SENDER)).toBe(true);
    expect(isExtensionPage(WEB_SENDER)).toBe(false);
    expect(isExtensionPage(undefined)).toBe(false);
  });
});

describe('handleMessage', () => {
  it('refuses messages from web pages, even with a valid type', async () => {
    await expect(handleMessage({ type: 'settings:get' }, WEB_SENDER)).rejects.toThrow(/extension pages/);
  });

  it('returns settings to an extension page', async () => {
    const settings = await handleMessage({ type: 'settings:get' }, EXTENSION_SENDER);
    expect(settings.askThreshold).toBe(50);
  });

  it('passes validation errors back to the caller', async () => {
    await expect(
      handleMessage({ type: 'settings:set', payload: { askThreshold: 500 } }, EXTENSION_SENDER),
    ).rejects.toThrow(/askThreshold/);
  });

  it('rejects an unknown message type', async () => {
    await expect(handleMessage({ type: 'shell:run' }, EXTENSION_SENDER)).rejects.toThrow(/unknown message type/);
  });
});
