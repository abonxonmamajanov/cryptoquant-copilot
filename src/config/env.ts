import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  DATABASE_URL: z.string().optional().default(""),
  DIRECT_URL: z.string().optional().default(""),
  TELEGRAM_BOT_TOKEN: z.string().optional().default(""),
  TELEGRAM_CHANNEL_ID: z.string().optional().default(""),
  MEXC_API_KEY: z.string().optional().default(""),
  MEXC_API_SECRET: z.string().optional().default(""),
  BINANCE_API_KEY: z.string().optional().default(""),
  BINANCE_API_SECRET: z.string().optional().default(""),
  COINGECKO_API_KEY: z.string().optional().default(""),
  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL: z.string().optional().default("gemini-3-flash-preview"),
  PUBLIC_APP_URL: z.string().optional().default("https://cryptoquant-copilot.onrender.com"),
  RWA_ENABLED: z.string().optional().default("true"),
  SPOT_1D_ENABLED: z.string().optional().default("true"),
  MA200_RETEST_ENABLED: z.string().optional().default("true"),
  NY_MACRO_ENABLED: z.string().optional().default("true"),
  OWNER_ONLY_MODE: z.string().optional().default("true"),
  SCOUT_MIN_QUOTE_VOLUME_24H: z.coerce.number().default(500_000),
  SCOUT_MAX_UNIVERSE: z.coerce.number().default(280),
  SCOUT_WILDCARD_SLOTS: z.coerce.number().default(35),
  LIVE_STRATEGY_PROFILE: z.enum(["PRECISION_80", "LEGACY_ALL"]).default("PRECISION_80")
});

export const env = envSchema.parse(process.env);
