export const FLASH_LIVE = 'gemini-3.1-flash-live-preview';
export const GEMINI_4_LIVE = 'gemini-4-live';
export const phoneModel = () => process.env.GEMINI_LIVE_MODEL || FLASH_LIVE;

// Use identical speech settings for the protected opening and the live reply.
// Gemini 4 defaults to fast mode and rejects the older thinkingBudget field.
export function liveVoiceConfig(model, voiceName, language) {
  const speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName } } };
  if (model === GEMINI_4_LIVE) {
    if (language === 'hi') speechConfig.languageCode = 'hi-IN';
    if (language === 'en') speechConfig.languageCode = 'en-IN';
    return { speechConfig };
  }
  return { speechConfig, thinkingConfig: { thinkingBudget: 0 } };
}
