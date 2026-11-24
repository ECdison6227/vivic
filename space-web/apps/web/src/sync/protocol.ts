import { z } from "zod";
export const DisplayPreferencesSchema = z.strictObject({
  theme: z.enum(["auto", "light", "dark"]),
  reducedMotion: z.boolean(), subtitles: z.boolean(),
  ambientMotion: z.enum(["off", "subtle", "vivid"]).optional(),
  ambientIntensity: z.number().finite().min(0).max(1).optional(),
  dayStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
  dayEnd: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
});
export type DisplayPreferences = z.infer<typeof DisplayPreferencesSchema>;
// New installs and resets follow the local daylight schedule by default.
export const DEFAULT_DISPLAY_PREFERENCES: DisplayPreferences = {
  theme: "auto", reducedMotion: false, subtitles: true,
};
