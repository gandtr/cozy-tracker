// Admission policy v3 for the hosted studio. Bump `version` whenever a value changes:
// admission results record the version they were judged under.
export const POLICY = Object.freeze({
  version: 3, // v2: IT instrument envelopes; v3: render recipes (route and seamless loop)
  maxJsonBytes: 2_000_000, // UTF-8 bytes of JSON.stringify(song)
  maxPatterns: 128,
  maxChannels: 32,
  maxRows: 256, // per pattern
  maxSamples: 64,
  maxSampleBytes16: 8_388_608, // all sample data as 16-bit PCM: frames x channels x 2
  maxAudioSeconds: 360,
  maxRenderWallMs: 120_000,
  maxMemoryBytes: 1_000_000_000,
  renderRates: Object.freeze([22050, 44100, 48000]),
  maxTimelineRows: 16_384, // rows the order list plays
  maxAnalysisTicks: 500_000, // those rows x the largest speed
  maxAnalysisWork: 4_000_000, // those ticks x the channel count (clash checks grow with it)
  maxAnalysisWarnings: 1_000, // warnings past this are dropped (a limitation says so)
  maxSidBytes: 32_768, // a built .sid (enforced at build)
  maxEnvelopePoints: 25, // per instrument envelope (IT's own limit)
  maxEnvelopeTicks: 9_999, // the last envelope point's tick
  // What a build may render (tools/hosted/route.js validateRecipe). A route's music
  // stays within maxAudioSeconds; a ring-out tail of up to maxTailSeconds comes after it.
  recipes: Object.freeze({
    ids: Object.freeze(['default-v1', 'route-v1', 'loop-v1']),
    rate: 48000,
    maxSteps: 16,
    maxRepeats: 8,
    endings: Object.freeze(['fade', 'ring-out', 'loop-seam']),
    maxTailSeconds: 8,
  }),
});
