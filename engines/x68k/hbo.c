/* HBO1 player core (hbo.h; the format: docs/x68k-export.md). Portable C99, no library calls: the same file runs
 * on the X68000 and in the host tests. Big-endian fields are read byte by byte. */
#include "hbo.h"

enum { NOTE = 0x80, PITCH, KEYOFF, VOL, PATCH, PAN, TEMPO, PCM, PCMOFF, LFO, LOOP = 0xFE, END = 0xFF };

struct stream {
	const uint8_t *p, *loop;
	uint16_t wait;
	uint8_t live, ch;           /* ch: the OPM channel (FM streams) */
	uint8_t patch, att, pan;    /* FM: patch number (0xFF none), attenuation, $20 bits 7-6 */
};

volatile uint32_t hbo_ticks;
volatile uint8_t hbo_playing, hbo_loops;
uint8_t hbo_music_ch = 6, hbo_wide;
void (*volatile hbo_tick_hook)(void);
static const uint8_t *song, *patches, *pcm_table;
static struct stream st[2 + HBO_FM_MAX];   /* control, FM channels, ADPCM */
static uint8_t n_streams, loops, ticking;
static uint16_t shadow[256];               /* 0: unknown; 0x100 | val: known ($08/$14 store val only) */
static uint8_t kc_of[96];                  /* OPM pitch >> 6 -> KC: octave << 4 | note code (C# .. C) */
static uint8_t car_of[HBO_FM_MAX];         /* each channel's carrier mask as last loaded: 0x10 | mask, 0 unknown */

static uint32_t be32(const uint8_t *p)
{
	return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

void hbo_opm(uint8_t reg, uint8_t val)
{
	if (reg != 0x08 && reg != 0x14) {
		uint16_t tag = (uint16_t)(0x100 | val);
		if (shadow[reg] == tag)
			return;
		shadow[reg] = tag;
	} else {
		shadow[reg] = val;
	}
	hbo_hw_opm(reg, val);
}

uint8_t hbo_opm_shadow(uint8_t reg)
{
	return (uint8_t)shadow[reg];
}

static const uint8_t *patch_of(const struct stream *s)
{
	return patches + 28 * s->patch;
}

/* the carriers' TL: the patch's plus the channel's attenuation */
static void volume(struct stream *s)
{
	if (s->patch == 0xFF)
		return;
	const uint8_t *pt = patch_of(s);
	for (uint8_t j = 0; j < 4; j++)
		if (pt[2] & (1 << j)) {
			uint16_t tl = (uint16_t)(pt[8 + j] + s->att);
			hbo_opm((uint8_t)(0x60 + 8 * j + s->ch), (uint8_t)(tl > 127 ? 127 : tl));
		}
}

/* The backend adds its bus attenuation to the carriers' TL only (src/x68k/sound.c bus), so the chip's TL for an
 * operator that turns from carrier to modulator (or back) with the same raw TL differs from what the shadow holds:
 * forget those TLs so the new patch's reach the backend (the ending's tick 3494, pulse_25 to bell_bright: M2's 35) */
static void carriers_changed(const struct stream *s, uint8_t mask)
{
	uint8_t diff = (uint8_t)(car_of[s->ch] ? (car_of[s->ch] ^ mask) & 15 : 15);
	car_of[s->ch] = (uint8_t)(0x10 | mask);
	for (uint8_t j = 0; j < 4; j++)
		if (diff & (1 << j))
			shadow[0x60 + 8 * j + s->ch] = 0;
}

static void load_patch(struct stream *s)
{
	const uint8_t *pt = patch_of(s);
	carriers_changed(s, pt[2]);
	hbo_opm((uint8_t)(0x20 + s->ch), (uint8_t)(s->pan | pt[0]));
	hbo_opm((uint8_t)(0x38 + s->ch), pt[1]);
	for (uint8_t r = 0; r < 6; r++)            /* $40 DT1/MUL .. $E0 D1L/RR, operators M1 M2 C1 C2 */
		for (uint8_t j = 0; j < 4; j++)
			if (r != 1 || !(pt[2] & (1 << j)))   /* the carriers' TL goes with the volume */
				hbo_opm((uint8_t)(0x40 + 0x20 * r + 8 * j + s->ch), pt[4 + 4 * r + j]);
	volume(s);
}

static void pitch(const struct stream *s, uint16_t p)
{
	uint16_t k = (uint16_t)(p >> 6);
	if (k >= 96)
		k %= 96;
	hbo_opm((uint8_t)(0x28 + s->ch), kc_of[k]);
	hbo_opm((uint8_t)(0x30 + s->ch), (uint8_t)((p & 63) << 2));
}

/* the events of this tick, up to the next wait */
static void run(struct stream *s)
{
	for (uint8_t guard = 0;;) {
		uint8_t b = *s->p++;
		if (b < 0x80) {
			s->wait = (uint16_t)(b + 1);
			return;
		}
		switch (b) {
		case NOTE:
			hbo_opm(0x08, s->ch);               /* key off, then the pitch, then all four operators on */
			pitch(s, (uint16_t)(s->p[0] << 8 | s->p[1]));
			s->p += 2;
			hbo_opm(0x08, (uint8_t)(0x78 | s->ch));
			break;
		case PITCH:
			pitch(s, (uint16_t)(s->p[0] << 8 | s->p[1]));
			s->p += 2;
			break;
		case KEYOFF:
			hbo_opm(0x08, s->ch);
			break;
		case VOL:
			s->att = *s->p++;
			volume(s);
			break;
		case PATCH:
			s->patch = *s->p++;
			load_patch(s);
			break;
		case PAN:
			s->pan = *s->p++;
			if (s->patch != 0xFF)
				hbo_opm((uint8_t)(0x20 + s->ch), (uint8_t)(s->pan | patch_of(s)[0]));
			break;
		case TEMPO:
			hbo_hw_timer(*s->p++);
			break;
		case PCM: {
			const uint8_t *e = pcm_table + 12 * *s->p++;
			hbo_hw_pcm(song + be32(e), be32(e + 4), e[8]);
			break;
		}
		case PCMOFF:
			hbo_hw_pcm(0, 0, 0);
			break;
		case LFO:                                  /* version 2: LFRQ, AMD, PMD, wave; $1B's CT bits are kept */
			hbo_opm(0x18, s->p[0]);
			hbo_opm(0x19, (uint8_t)(s->p[1] & 0x7F));
			hbo_opm(0x19, (uint8_t)(0x80 | s->p[2]));
			hbo_opm(0x1B, (uint8_t)((shadow[0x1B] & 0xC0) | (s->p[3] & 3)));
			s->p += 4;
			break;
		case LOOP:
			s->loop = s->p;
			break;
		case END:
			if (!loops || !s->loop || ++guard > 1) {   /* a loop with no wait in it would never end */
				s->live = 0;
				return;
			}
			s->p = s->loop;
			if (s == &st[0])
				hbo_loops++;
			break;
		default:
			s->live = 0;                               /* not a stream this player knows */
			return;
		}
	}
}

void hbo_tick(void)
{
	if (!hbo_playing || ticking)
		return;
	ticking = 1;
	uint8_t live = 0;
	for (uint8_t i = 0; i < n_streams; i++) {
		struct stream *s = &st[i];
		if (!s->live)
			continue;
		if (s->wait && --s->wait) {
			live = 1;
			continue;
		}
		run(s);
		live |= s->live;
	}
	hbo_ticks++;
	if (hbo_tick_hook)
		hbo_tick_hook();
	if (!live)
		hbo_playing = 0;
	ticking = 0;
}

static void quiet(uint8_t n)   /* the music's channels keyed off */
{
	for (uint8_t c = 0; c < n; c++)
		hbo_opm(0x08, c);
}

int hbo_play(const void *file)
{
	const uint8_t *h = file;
	if (h[0] != 'H' || h[1] != 'B' || h[2] != 'O' || h[3] != '1' || h[4] != 0 || h[5] < 1 || h[5] > 2 || h[8] > HBO_FM_MAX)
		return -1;
	hbo_hw_lock(1);
	hbo_playing = 0;
	song = h;
	loops = h[7] & 1;
	uint8_t n = h[8] > 6 ? h[8] : 6;
	quiet(n > hbo_music_ch ? n : hbo_music_ch);
	if ((hbo_music_ch = n) > 6) {   /* 6-7 were the effects': their $28/$30 went around the shadow (fmfx.c) */
		hbo_wide = 1;
		for (uint16_t r = 0x26; r < 0x100; r += 8)
			shadow[r] = shadow[r + 1] = 0;
		car_of[6] = car_of[7] = 0;   /* the effects' algorithms there are not known */
		if (n > 7)
			hbo_opm(0x0F, 0);
	}
	n_streams = (uint8_t)(1 + h[8] + (h[9] ? 1 : 0));
	patches = h + be32(h + 14);
	pcm_table = h + be32(h + 18);
	for (uint8_t k = 0; k < 96; k++) {
		static const uint8_t code[12] = {0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14};
		kc_of[k] = (uint8_t)((k / 12) << 4 | code[k % 12]);
	}
	for (uint8_t i = 0; i < n_streams; i++) {
		struct stream *s = &st[i];
		s->p = h + be32(h + 22 + 4 * i);
		s->loop = 0;
		s->wait = 0;
		s->live = 1;
		s->ch = (uint8_t)(i - 1);
		s->patch = 0xFF;
		s->att = 0;
		s->pan = 0xC0;
	}
	hbo_hw_pcm(0, 0, 0);
	hbo_ticks = 0;
	hbo_loops = 0;
	hbo_playing = 1;
	hbo_hw_timer(h[12]);
	hbo_hw_lock(0);
	return 0;
}

void hbo_stop(void)
{
	hbo_hw_lock(1);
	hbo_playing = 0;
	quiet(hbo_music_ch);
	hbo_music_ch = 6;
	hbo_hw_pcm(0, 0, 0);
	hbo_opm(0x19, 0x00);        /* the LFO's depths to 0 (a version 2 song may have set them) */
	hbo_opm(0x19, 0x80);
	hbo_opm(0x14, 0x30);        /* timer B: IRQ off, flags reset (audio.md Model $14) */
	hbo_hw_lock(0);
}
