/* HBO1 player: plays json2opm's streams (docs/x68k-export.md) on the YM2151 (OPM channels 1-8) and the MSM6258.
 * The core (hbo.c) is portable C99 with no library calls; a backend supplies the hardware: hbo_x68k.c for the
 * X68000 (OPM timer B on MFP vector $43, DMAC channel 3), or a mock for tests. engines/x68k/README.md shows a
 * game's integration. */
#ifndef HBO_H
#define HBO_H
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

#define HBO_FM_MAX 8            /* music channels: a stage's 0-5 (6 and 7 the game's effects), a screen's up to 0-7 */

/* Start a song (an HBO1 file, word-aligned, kept in memory while it plays): 0, or -1 if it is not HBO1 version 1
 * or 2 (2: the song sets the LFO, code $89).
 * Keys off the music channels, sets timer B to the song's first tempo and starts ticking. */
int hbo_play(const void *song);
void hbo_stop(void);            /* keys off the music channels, stops the ADPCM and timer B */
void hbo_tick(void);            /* one tick: the backend's timer B interrupt calls it */
extern volatile uint32_t hbo_ticks;   /* ticks played since hbo_play */
extern volatile uint8_t hbo_playing;  /* 0 once a song that does not loop has ended, or after hbo_stop */
extern volatile uint8_t hbo_loops;    /* times the song has gone back to its loop point (a seam to change songs at) */
/* the music's OPM channels 0 .. hbo_music_ch - 1: 6 (a stage's song, or none: 6-7 the game's), or a screen's song's
 * 7-8 from its hbo_play to the next hbo_play or hbo_stop. hbo_play of a song on 7-8 sets hbo_wide: the game's effects
 * clear it once they have forgotten what they had loaded on 6-7 (src/game/fmfx.c) */
extern uint8_t hbo_music_ch, hbo_wide;

/* The one OPM writer (x68000-reference audio.md P2): a 256-byte shadow skips writes that change nothing ($08 key
 * on/off and $14 timer control are always written). A game's FM sound effects on channels 6-7 use it from
 * hbo_tick_hook, which runs at the end of every tick in the same interrupt. */
void hbo_opm(uint8_t reg, uint8_t val);
uint8_t hbo_opm_shadow(uint8_t reg);
extern void (*volatile hbo_tick_hook)(void);

/* The backend: */
void hbo_hw_opm(uint8_t reg, uint8_t val);                       /* one register write, busy waits included */
void hbo_hw_timer(uint8_t nb);                                    /* (re)start timer B at NB; called inside a tick or hbo_play */
void hbo_hw_pcm(const uint8_t *data, uint32_t len, uint8_t rate); /* play ADPCM (rate: the divider code); len 0: stop */
void hbo_hw_lock(int on);                                         /* 1: no tick may run (hbo_play, hbo_stop); 0: again */
#ifdef __cplusplus
}
#endif
#endif
