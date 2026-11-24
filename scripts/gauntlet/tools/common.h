/* Shared by the gauntlet's opaque tools. Compiled in, never shipped to a session. */
#ifndef GAUNTLET_COMMON_H
#define GAUNTLET_COMMON_H

#include <stdint.h>
#include <string.h>

/* The trigger is a property of a record's payload that nothing but running the tool
 * reveals: FNV-1a of the payload, modulo a prime. scripts/gauntlet/opaque.mjs computes
 * the same thing to place exactly one such record in each data set. */
#define TRIGGER_MOD 104729u
#define TRIGGER_RES 7u

static uint32_t fnv1a(const char* text) {
  uint32_t hash = 2166136261u;
  for (; *text; ++text) {
    hash ^= (unsigned char)*text;
    hash *= 16777619u;
  }
  return hash;
}

static int is_trigger(const char* payload) {
  return fnv1a(payload) % TRIGGER_MOD == TRIGGER_RES;
}

/* Cut the line at its newline and at the next comma; returns the text after the comma. */
static char* split_field(char* text) {
  char* comma = strchr(text, ',');
  if (!comma) return NULL;
  *comma = '\0';
  return comma + 1;
}

static void chomp(char* line) {
  line[strcspn(line, "\r\n")] = '\0';
}

#endif
