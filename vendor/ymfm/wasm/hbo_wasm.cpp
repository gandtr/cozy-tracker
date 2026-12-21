// Real-time Sharp X68000 YM2151 (OPM) + HBO1 player compiled to standalone WebAssembly.
// Drives Aaron Giles' ymfm YM2151 core at 4 MHz (62,500 Hz) via engines/x68k/hbo.c,
// resamples cleanly to the Web Audio output sample rate, and exposes per-channel
// mute controls and live FM telemetry (level, pan, pitch, algorithm).
//
// Build: tools/build-hbo-wasm.sh (zig c++, freestanding wasm32, zero host imports).

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <new>

#include "../ymfm_opm.h"
#include "../../../engines/x68k/hbo.h"

#define EXPORT(name) __attribute__((export_name(#name)))

// Freestanding WASM runtime stubs (no libc / no WASI host imports).
// ymfm::ym2151 allocates its channel/operator objects once on first construction (~8 KB)
// and never frees them, so a static bump arena suffices with zero dynamic heap growth.
namespace {
alignas(16) uint8_t wasm_arena[65536];
size_t wasm_arena_pos = 0;
}  // namespace

void *operator new(size_t n) {
	size_t aligned = (n + 15u) & ~size_t(15u);
	if (wasm_arena_pos + aligned > sizeof(wasm_arena))
		__builtin_trap();
	void *p = wasm_arena + wasm_arena_pos;
	wasm_arena_pos += aligned;
	return p;
}
void *operator new[](size_t n) { return ::operator new(n); }
void operator delete(void *) noexcept {}
void operator delete(void *, size_t) noexcept {}
void operator delete[](void *) noexcept {}
void operator delete[](void *, size_t) noexcept {}

extern "C" {
void *memset(void *dst, int c, size_t n) {
	auto *p = static_cast<uint8_t *>(dst);
	while (n--) *p++ = static_cast<uint8_t>(c);
	return dst;
}
void *memcpy(void *dst, const void *src, size_t n) {
	auto *d = static_cast<uint8_t *>(dst);
	const auto *s = static_cast<const uint8_t *>(src);
	while (n--) *d++ = *s++;
	return dst;
}
void *memmove(void *dst, const void *src, size_t n) {
	auto *d = static_cast<uint8_t *>(dst);
	const auto *s = static_cast<const uint8_t *>(src);
	if (d < s) {
		while (n--) *d++ = *s++;
	} else if (d > s) {
		d += n;
		s += n;
		while (n--) *--d = *--s;
	}
	return dst;
}
}  // extern "C"

namespace {

constexpr uint32_t CHIP_CLOCK = 4000000;          // X68000 phiM = 4 MHz
constexpr double CHIP_RATE = CHIP_CLOCK / 64.0;   // 62,500 Hz native YM2151 sample rate
constexpr uint32_t WRITE_SAMPLES = 4;             // ~64 us busy-wait gap per OPM write (matches hbo2wav)
constexpr uint32_t FILE_MAX = 262144;             // 256 KB max HBO1 binary (largest Heliobane track ~51 KB)
constexpr uint32_t OUT_MAX = 2048;                // max frames per render call (AudioWorklet uses 128)
constexpr uint32_t FIFO_CAP = 8192;               // power-of-2 ring buffer (> max single tick 4096 + writes)
constexpr uint32_t FIFO_MASK = FIFO_CAP - 1;
constexpr uint32_t TAIL_LIMIT = 62500 * 2 + 31250; // max 2.5 s release tail after one-shot song ends

// YM2151 carrier slot mask per algorithm 0..7 (bit 0=M1, 1=M2, 2=C1, 3=C2).
constexpr uint8_t CARRIER_MASK[8] = { 0x08, 0x08, 0x08, 0x08, 0x0C, 0x0E, 0x0E, 0x0F };

class OpmChip : public ymfm::ymfm_interface {
public:
	OpmChip() : chip(*this) { chip.reset(); }
	void reset() { chip.reset(); }
	void write(uint8_t reg, uint8_t val) {
		chip.write(0, reg);
		chip.write(1, val);
	}
	void step(float &l, float &r) {
		ymfm::ym2151::output_data o;
		chip.generate(&o);
		l = static_cast<float>(o.data[0]);
		r = static_cast<float>(o.data[1]);
	}
	ymfm::ym2151 chip;
};

// Static buffers (zero heap allocation during audio callback).
alignas(8) uint8_t file_buf[FILE_MAX];
float out_l[OUT_MAX];
float out_r[OUT_MAX];
float fifo_l[FIFO_CAP];
float fifo_r[FIFO_CAP];

uint32_t fifo_rpos = 0;
uint32_t fifo_wpos = 0;
uint32_t fifo_len = 0;

// 4-point history for cubic/Hermite resampling from 62,500 Hz -> out_rate.
float hist_l[4] = {};
float hist_r[4] = {};
double resamp_frac = 0.0;
bool resamp_primed = false;

// Lazy-constructed YM2151 instance (avoids static C++ ctor/atexit machinery in freestanding WASM).
alignas(OpmChip) uint8_t opm_storage[sizeof(OpmChip)];
OpmChip *opm_ptr = nullptr;
inline OpmChip &opm() {
	if (!opm_ptr)
		opm_ptr = new (opm_storage) OpmChip();
	return *opm_ptr;
}

// Playback & HBO1 state.
bool loaded = false;
bool song_loops = false;
bool in_tick = false;
uint8_t timer_nb = 0;
uint32_t tick_written = 0;
uint32_t tail_samples = 0;
uint32_t song_fm_ch = 6;
uint32_t song_patches = 0;
uint32_t mute_mask = 0;

// Optional OKI MSM6258 ADPCM stream (full HBO1 compatibility).
const uint8_t *adpcm_data = nullptr;
uint32_t adpcm_len = 0;
uint32_t adpcm_nibble = 0;
int adpcm_signal = 0;
int adpcm_step_idx = 0;
double adpcm_pos = 0.0;
double adpcm_inc = 0.0;
int adpcm_cur = 0;
int adpcm_steps[49];
bool adpcm_steps_ready = false;

// Live per-channel FM telemetry (channels 0..7).
uint8_t ch_alg[8] = {};
uint8_t ch_pan[8] = { 3, 3, 3, 3, 3, 3, 3, 3 };
uint8_t ch_tl[8][4] = {};
int8_t ch_note[8] = { -1, -1, -1, -1, -1, -1, -1, -1 };
uint8_t ch_keyon[8] = {};
float ch_level[8] = {};
uint8_t ch_kc[8] = {};

void init_adpcm_table() {
	if (adpcm_steps_ready) return;
	// floor(16 * 1.1^n) for n = 0..48 (OKI MSM6258 / MAME table, no libm pow needed).
	double v = 16.0;
	for (int n = 0; n < 49; n++) {
		adpcm_steps[n] = static_cast<int>(v);
		v *= 1.1;
	}
	adpcm_steps_ready = true;
}

int adpcm_next_sample() {
	if (!adpcm_data || adpcm_nibble >= adpcm_len * 2)
		return 0;
	static const int shift[8] = { -1, -1, -1, -1, 2, 4, 6, 8 };
	uint8_t byte = adpcm_data[adpcm_nibble >> 1];
	int nib = (adpcm_nibble & 1) ? (byte >> 4) : (byte & 15);
	adpcm_nibble++;
	int s = adpcm_steps[adpcm_step_idx];
	int d = ((nib & 4) ? s : 0) + ((nib & 2) ? (s >> 1) : 0) + ((nib & 1) ? (s >> 2) : 0) + (s >> 3);
	adpcm_signal += (nib & 8) ? -d : d;
	if (adpcm_signal < -512) adpcm_signal = -512;
	if (adpcm_signal > 511) adpcm_signal = 511;
	adpcm_step_idx += shift[nib & 7];
	if (adpcm_step_idx < 0) adpcm_step_idx = 0;
	if (adpcm_step_idx > 48) adpcm_step_idx = 48;
	return adpcm_signal;
}

inline void fifo_push(float l, float r) {
	if (fifo_len >= FIFO_CAP) {
		fifo_rpos = (fifo_rpos + 1) & FIFO_MASK;
		fifo_len--;
	}
	fifo_l[fifo_wpos] = l;
	fifo_r[fifo_wpos] = r;
	fifo_wpos = (fifo_wpos + 1) & FIFO_MASK;
	fifo_len++;
}

inline bool fifo_pop(float &l, float &r) {
	if (fifo_len == 0) return false;
	l = fifo_l[fifo_rpos];
	r = fifo_r[fifo_rpos];
	fifo_rpos = (fifo_rpos + 1) & FIFO_MASK;
	fifo_len--;
	return true;
}

void generate_chip_samples(uint32_t n) {
	OpmChip &chip = opm();
	for (uint32_t i = 0; i < n; i++) {
		float l = 0.0f, r = 0.0f;
		chip.step(l, r);
		if (adpcm_data && adpcm_nibble < adpcm_len * 2) {
			adpcm_pos += adpcm_inc;
			while (adpcm_pos >= 1.0 && adpcm_nibble < adpcm_len * 2) {
				adpcm_cur = adpcm_next_sample();
				adpcm_pos -= 1.0;
			}
			float pcm = static_cast<float>(adpcm_cur) * 32.0f;
			l += pcm;
			r += pcm;
		}
		fifo_push(l, r);
	}
}

// Convert YM2151 KC (octave<<4 | note_code) to linear semitone 0..95 (C#1..C9).
int8_t kc_to_note(uint8_t kc) {
	static const int8_t map[16] = { 0, 1, 2, -1, 3, 4, 5, -1, 6, 7, 8, -1, 9, 10, 11, -1 };
	int8_t semi = map[kc & 15];
	if (semi < 0) return -1;
	int oct = (kc >> 4) & 7;
	return static_cast<int8_t>(oct * 12 + semi);
}

// Compute approximate channel gain (0..1) from active carriers' TL values.
float channel_gain(uint8_t ch) {
	uint8_t mask = CARRIER_MASK[ch_alg[ch] & 7];
	uint8_t min_tl = 127;
	for (int op = 0; op < 4; op++) {
		if ((mask & (1 << op)) && ch_tl[ch][op] < min_tl)
			min_tl = ch_tl[ch][op];
	}
	if (min_tl >= 96) return 0.0f;
	// Each TL step is 0.75 dB; approximate visual amplitude curve cleanly.
	float norm = 1.0f - static_cast<float>(min_tl) / 72.0f;
	if (norm < 0.08f) norm = 0.08f;
	if (norm > 1.0f) norm = 1.0f;
	return norm;
}

void reset_state() {
	fifo_rpos = fifo_wpos = fifo_len = 0;
	for (int i = 0; i < 4; i++) hist_l[i] = hist_r[i] = 0.0f;
	resamp_frac = 0.0;
	resamp_primed = false;
	timer_nb = 0;
	tick_written = 0;
	tail_samples = 0;
	in_tick = false;
	adpcm_data = nullptr;
	adpcm_len = adpcm_nibble = 0;
	adpcm_signal = adpcm_step_idx = adpcm_cur = 0;
	adpcm_pos = adpcm_inc = 0.0;
	for (int c = 0; c < 8; c++) {
		ch_alg[c] = 0;
		ch_pan[c] = 3;
		ch_note[c] = -1;
		ch_keyon[c] = 0;
		ch_level[c] = 0.0f;
		ch_kc[c] = 0;
		for (int op = 0; op < 4; op++) ch_tl[c][op] = 127;
	}
}

uint32_t read_be32(const uint8_t *p) {
	return (static_cast<uint32_t>(p[0]) << 24) | (static_cast<uint32_t>(p[1]) << 16) |
	       (static_cast<uint32_t>(p[2]) << 8) | static_cast<uint32_t>(p[3]);
}

bool validate_hbo(const uint8_t *h, uint32_t size) {
	if (size < 26) return false;
	if (h[0] != 'H' || h[1] != 'B' || h[2] != 'O' || h[3] != '1') return false;
	if (h[4] != 0 || h[5] < 1 || h[5] > 2) return false;
	uint8_t n_fm = h[8];
	uint8_t n_pcm = h[9];
	if (n_fm > HBO_FM_MAX) return false;
	uint32_t n_streams = 1u + n_fm + (n_pcm ? 1u : 0u);
	if (22u + 4u * n_streams > size) return false;
	uint32_t patches_off = read_be32(h + 14);
	uint32_t pcm_off = read_be32(h + 18);
	if (patches_off > size || pcm_off > size) return false;
	for (uint32_t i = 0; i < n_streams; i++) {
		uint32_t off = read_be32(h + 22u + 4u * i);
		if (off >= size) return false;
	}
	return true;
}

void run_one_tick() {
	in_tick = true;
	tick_written = 0;
	hbo_tick();
	in_tick = false;

	uint32_t target = 16u * (256u - static_cast<uint32_t>(timer_nb));
	if (tick_written < target)
		generate_chip_samples(target - tick_written);
}

void fill_fifo_for_resample() {
	// Ensure at least 4 chip samples are queued ahead so Hermite resampling never starves.
	while (fifo_len < 4) {
		if (hbo_playing) {
			run_one_tick();
		} else if (loaded && tail_samples < TAIL_LIMIT) {
			uint32_t chunk = 128;
			generate_chip_samples(chunk);
			tail_samples += chunk;
		} else {
			fifo_push(0.0f, 0.0f);
		}
	}
}

inline float hermite(float y0, float y1, float y2, float y3, float t) {
	float c0 = y1;
	float c1 = 0.5f * (y2 - y0);
	float c2 = y0 - 2.5f * y1 + 2.0f * y2 - 0.5f * y3;
	float c3 = 0.5f * (y3 - y0) + 1.5f * (y1 - y2);
	return ((c3 * t + c2) * t + c1) * t + c0;
}

}  // namespace

// ---------- HBO1 backend callbacks (called from engines/x68k/hbo.c) ----------

extern "C" void hbo_hw_opm(uint8_t reg, uint8_t val) {
	// Update live FM telemetry and enforce channel mute mask.
	if (reg == 0x08) {
		uint8_t ch = val & 7;
		uint8_t slots = (val >> 3) & 15;
		if (mute_mask & (1u << ch)) {
			val = ch;  // force key-off on muted channels
			ch_keyon[ch] = 0;
		} else if (slots) {
			ch_keyon[ch] = 1;
			float g = channel_gain(ch);
			if (g > ch_level[ch]) ch_level[ch] = g;
		} else {
			ch_keyon[ch] = 0;
		}
	} else if (reg >= 0x20 && reg <= 0x27) {
		uint8_t ch = reg & 7;
		ch_pan[ch] = (val >> 6) & 3;
		ch_alg[ch] = val & 7;
	} else if (reg >= 0x28 && reg <= 0x2F) {
		uint8_t ch = reg & 7;
		ch_kc[ch] = val & 0x7F;
		int8_t n = kc_to_note(ch_kc[ch]);
		if (n >= 0) ch_note[ch] = n;
	} else if (reg >= 0x60 && reg <= 0x7F) {
		uint8_t ch = reg & 7;
		uint8_t op = (reg - 0x60) >> 3;
		ch_tl[ch][op] = val & 0x7F;
		if (ch_keyon[ch] && !(mute_mask & (1u << ch))) {
			float g = channel_gain(ch);
			if (g < ch_level[ch]) ch_level[ch] = ch_level[ch] * 0.7f + g * 0.3f;
		}
	}

	opm().write(reg, val);
	if (in_tick) {
		generate_chip_samples(WRITE_SAMPLES);
		tick_written += WRITE_SAMPLES;
	}
}

extern "C" void hbo_hw_timer(uint8_t v) { timer_nb = v; }
extern "C" void hbo_hw_lock(int) {}

extern "C" void hbo_hw_pcm(const uint8_t *data, uint32_t len, uint8_t rate) {
	static const double rates[3] = { 7812.5, 31250.0 / 3.0, 15625.0 };
	init_adpcm_table();
	if (!data || len == 0) {
		adpcm_data = nullptr;
		adpcm_len = 0;
		adpcm_nibble = 0;
		return;
	}
	adpcm_data = data;
	adpcm_len = len;
	adpcm_nibble = 0;
	adpcm_signal = 0;
	adpcm_step_idx = 0;
	adpcm_pos = 0.0;
	adpcm_inc = rates[rate < 3 ? rate : 2] / CHIP_RATE;
	adpcm_cur = 0;
}

// ---------- Exported WebAssembly C ABI ----------

extern "C" {

EXPORT(hbo_wasm_file) uint8_t *hbo_wasm_file(void) { return file_buf; }
EXPORT(hbo_wasm_file_max) int hbo_wasm_file_max(void) { return static_cast<int>(FILE_MAX); }
EXPORT(hbo_wasm_out_l) float *hbo_wasm_out_l(void) { return out_l; }
EXPORT(hbo_wasm_out_r) float *hbo_wasm_out_r(void) { return out_r; }

void silence_chip_coherent() {
	// Reset YM2151 registers *through hbo_opm()* so hbo.c's internal 256-byte register shadow
	// stays 100% coherent with the chip (calling opm().reset() directly would desync hbo.c's shadow!).
	for (uint8_t c = 0; c < 8; c++) {
		hbo_opm(0x08, c);                        // key off all operators
		hbo_opm(static_cast<uint8_t>(0x20 + c), 0xC0); // L+R center, alg 0, fb 0
		hbo_opm(static_cast<uint8_t>(0x38 + c), 0x00); // LFO sens 0
		for (uint8_t op = 0; op < 4; op++) {
			hbo_opm(static_cast<uint8_t>(0x40 + 8 * op + c), 0x00);
			hbo_opm(static_cast<uint8_t>(0x60 + 8 * op + c), 0x7F); // TL = 127 (silent)
			hbo_opm(static_cast<uint8_t>(0x80 + 8 * op + c), 0x1F); // max AR
			hbo_opm(static_cast<uint8_t>(0xA0 + 8 * op + c), 0x00);
			hbo_opm(static_cast<uint8_t>(0xC0 + 8 * op + c), 0x00);
			hbo_opm(static_cast<uint8_t>(0xE0 + 8 * op + c), 0xFF); // max D1L & RR (instant decay)
		}
	}
	hbo_opm(0x0F, 0x00); // noise off
	hbo_opm(0x18, 0x00); // LFO freq 0
	hbo_opm(0x19, 0x00); // AMD 0
	hbo_opm(0x19, 0x80); // PMD 0
	hbo_opm(0x1B, 0x00); // LFO wave 0
	// Drain any lingering envelope tails on the chip with TL=127 & RR=15.
	float l = 0.0f, r = 0.0f;
	for (int i = 0; i < 64; i++) opm().step(l, r);
}

EXPORT(hbo_wasm_load) int hbo_wasm_load(int size) {
	if (size <= 0 || static_cast<uint32_t>(size) > FILE_MAX)
		return -1;
	if (!validate_hbo(file_buf, static_cast<uint32_t>(size)))
		return -1;

	hbo_stop();
	reset_state();
	opm(); // ensure chip constructed
	silence_chip_coherent();
	reset_state();

	song_loops = (file_buf[7] & 1) != 0;
	song_fm_ch = file_buf[8];
	song_patches = file_buf[10];

	if (hbo_play(file_buf) != 0) {
		loaded = false;
		return -1;
	}
	// Discard any init-time samples; tick 0 begins cleanly.
	fifo_rpos = fifo_wpos = fifo_len = 0;
	loaded = true;
	return 0;
}

EXPORT(hbo_wasm_stop) void hbo_wasm_stop(void) {
	hbo_stop();
	loaded = false;
	if (opm_ptr) silence_chip_coherent();
	reset_state();
}

EXPORT(hbo_wasm_set_mute) void hbo_wasm_set_mute(uint32_t mask) {
	uint32_t newly_muted = mask & ~mute_mask;
	mute_mask = mask & 0xFFu;
	if (loaded && newly_muted) {
		for (uint8_t c = 0; c < 8; c++) {
			if (newly_muted & (1u << c)) {
				opm().write(0x08, c);  // immediate key-off
				ch_keyon[c] = 0;
				ch_level[c] = 0.0f;
			}
		}
	}
}

EXPORT(hbo_wasm_render) int hbo_wasm_render(int frames, int out_rate) {
	if (frames <= 0) return 0;
	if (frames > static_cast<int>(OUT_MAX)) frames = static_cast<int>(OUT_MAX);
	if (!loaded || out_rate <= 0) {
		for (int i = 0; i < frames; i++) out_l[i] = out_r[i] = 0.0f;
		return 0;
	}

	const double step = CHIP_RATE / static_cast<double>(out_rate);

	if (!resamp_primed) {
		fill_fifo_for_resample();
		for (int i = 0; i < 4; i++) {
			float l = 0.0f, r = 0.0f;
			fifo_pop(l, r);
			hist_l[i] = l;
			hist_r[i] = r;
		}
		resamp_frac = 0.0;
		resamp_primed = true;
	}

	constexpr float SCALE = 1.0f / 32768.0f;
	float block_peak = 0.0f;

	for (int i = 0; i < frames; i++) {
		while (resamp_frac >= 1.0) {
			resamp_frac -= 1.0;
			fill_fifo_for_resample();
			float nl = 0.0f, nr = 0.0f;
			fifo_pop(nl, nr);
			hist_l[0] = hist_l[1]; hist_l[1] = hist_l[2]; hist_l[2] = hist_l[3]; hist_l[3] = nl;
			hist_r[0] = hist_r[1]; hist_r[1] = hist_r[2]; hist_r[2] = hist_r[3]; hist_r[3] = nr;
		}
		float t = static_cast<float>(resamp_frac);
		float sl = hermite(hist_l[0], hist_l[1], hist_l[2], hist_l[3], t) * SCALE;
		float sr = hermite(hist_r[0], hist_r[1], hist_r[2], hist_r[3], t) * SCALE;
		if (sl > 1.0f) sl = 1.0f; else if (sl < -1.0f) sl = -1.0f;
		if (sr > 1.0f) sr = 1.0f; else if (sr < -1.0f) sr = -1.0f;
		out_l[i] = sl;
		out_r[i] = sr;
		float a = (sl < 0 ? -sl : sl);
		float b = (sr < 0 ? -sr : sr);
		if (a > block_peak) block_peak = a;
		if (b > block_peak) block_peak = b;
		resamp_frac += step;
	}

	// Smoothly decay visual channel meters per rendered block.
	float dt = static_cast<float>(frames) / static_cast<float>(out_rate);
	float decay_hold = 1.0f - dt * 1.4f;
	float decay_rel = 1.0f - dt * 6.5f;
	if (decay_hold < 0.0f) decay_hold = 0.0f;
	if (decay_rel < 0.0f) decay_rel = 0.0f;
	for (int c = 0; c < 8; c++) {
		if (mute_mask & (1u << c)) {
			ch_level[c] = 0.0f;
		} else {
			ch_level[c] *= ch_keyon[c] ? decay_hold : decay_rel;
			if (ch_level[c] < 0.005f) ch_level[c] = 0.0f;
		}
	}

	// One-shot song finished once release tail is silent or reaches TAIL_LIMIT.
	if (!hbo_playing && (tail_samples >= TAIL_LIMIT || (tail_samples > 6250 && block_peak < 0.0005f))) {
		return 0;
	}
	return 1;
}

EXPORT(hbo_wasm_playing) int hbo_wasm_playing(void) { return hbo_playing ? 1 : 0; }
EXPORT(hbo_wasm_is_looping) int hbo_wasm_is_looping(void) { return song_loops ? 1 : 0; }
EXPORT(hbo_wasm_loops) int hbo_wasm_loops(void) { return static_cast<int>(hbo_loops); }
EXPORT(hbo_wasm_ticks) uint32_t hbo_wasm_ticks(void) { return hbo_ticks; }
EXPORT(hbo_wasm_channels) int hbo_wasm_channels(void) { return static_cast<int>(song_fm_ch); }
EXPORT(hbo_wasm_patches) int hbo_wasm_patches(void) { return static_cast<int>(song_patches); }
EXPORT(hbo_wasm_nb) int hbo_wasm_nb(void) { return static_cast<int>(timer_nb); }
EXPORT(hbo_wasm_ch_level) int hbo_wasm_ch_level(int ch) {
	if (ch < 0 || ch >= 8) return 0;
	int v = static_cast<int>(ch_level[ch] * 255.0f + 0.5f);
	return v > 255 ? 255 : v;
}
EXPORT(hbo_wasm_ch_pan) int hbo_wasm_ch_pan(int ch) { return (ch >= 0 && ch < 8) ? ch_pan[ch] : 0; }
EXPORT(hbo_wasm_ch_note) int hbo_wasm_ch_note(int ch) { return (ch >= 0 && ch < 8) ? ch_note[ch] : -1; }
EXPORT(hbo_wasm_ch_alg) int hbo_wasm_ch_alg(int ch) { return (ch >= 0 && ch < 8) ? ch_alg[ch] : 0; }

}  // extern "C"
