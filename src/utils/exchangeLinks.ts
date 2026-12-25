export function buildTradingViewMexcUrl(rawSymbol: string, interval: "15" | "60" | "240" | "D" = "15"): string {
  const symbol = rawSymbol.toUpperCase().trim();
  return `https://www.tradingview.com/chart/?symbol=MEXC:${encodeURIComponent(symbol)}&interval=${interval}`;
}

export function buildTelegramSignalReplyMarkup(rawSymbol: string, entryPrice: number) {
  const symbol = rawSymbol.toUpperCase().trim();
  const safeEntry = Number.isFinite(entryPrice) ? String(entryPrice) : "0";
  return {
    inline_keyboard: [
      [
        { text: "📈 TradingView (MEXC 15M)", url: buildTradingViewMexcUrl(symbol, "15") },
        { text: "🔄 Jonli narx", callback_data: `sig_refresh:${symbol}:${safeEntry}` }
      ],
      [
        { text: "📊 1H Grafik", callback_data: `sig_1h:${symbol}` },
        { text: "🧪 Backtest", callback_data: `sig_bt:${symbol}` }
      ],
      [
        { text: "🛒 Demoda sotib olish ($100)", callback_data: `demo_buy:${symbol}:100` }
      ],
      [
        { text: "💵 Demo $50", callback_data: `demo_buy:${symbol}:50` },
        { text: "💰 Demo $150", callback_data: `demo_buy:${symbol}:150` },
        { text: "📂 Ochiq savdolar", callback_data: "menu_positions" }
      ]
    ]
  };
}

export function buildSpot1dSignalReplyMarkup(rawSymbol: string, entryPrice: number) {
  const symbol = rawSymbol.toUpperCase().trim();
  const safeEntry = Number.isFinite(entryPrice) ? String(entryPrice) : "0";
  return {
    inline_keyboard: [
      [
        { text: "📈 TradingView (MEXC 1D)", url: buildTradingViewMexcUrl(symbol, "D") },
        { text: "🔄 Jonli narx", callback_data: `sig_refresh:${symbol}:${safeEntry}` }
      ],
      [
        { text: "📊 1H Grafik", callback_data: `sig_1h:${symbol}` },
        { text: "🧪 Backtest", callback_data: `sig_bt:${symbol}` }
      ],
      [
        { text: "🛒 Demoda sotib olish ($100)", callback_data: `demo_buy_spot1d:${symbol}:100` }
      ],
      [
        { text: "💵 Demo $50", callback_data: `demo_buy_spot1d:${symbol}:50` },
        { text: "💰 Demo $150", callback_data: `demo_buy_spot1d:${symbol}:150` },
        { text: "📂 Ochiq savdolar", callback_data: "menu_positions" }
      ]
    ]
  };
}

export function buildMa200SignalReplyMarkup(rawSymbol: string, entryPrice: number) {
  const symbol = rawSymbol.toUpperCase().trim();
  const safeEntry = Number.isFinite(entryPrice) ? String(entryPrice) : "0";
  return {
    inline_keyboard: [
      [
        { text: "📈 TradingView (MEXC 4H)", url: buildTradingViewMexcUrl(symbol, "240") },
        { text: "🔄 Jonli narx", callback_data: `sig_refresh:${symbol}:${safeEntry}` }
      ],
      [
        { text: "📊 1H Grafik", callback_data: `sig_1h:${symbol}` },
        { text: "🧪 Backtest", callback_data: `sig_bt:${symbol}` }
      ],
      [
        { text: "🛒 Demoda sotib olish ($100)", callback_data: `demo_buy:${symbol}:100` }
      ],
      [
        { text: "💵 Demo $50", callback_data: `demo_buy:${symbol}:50` },
        { text: "💰 Demo $150", callback_data: `demo_buy:${symbol}:150` },
        { text: "📂 Ochiq savdolar", callback_data: "menu_positions" }
      ]
    ]
  };
}
