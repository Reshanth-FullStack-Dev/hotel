# Hotel-for-a-Day Bot

Automated Node.js (18+, zero dependencies) bot for managing the hotel simulation via the Hotel API.

## Setup

Set your API key as an environment variable (or in a `.env` file, which is gitignored):

```bash
export HOTEL_KEY="your_hotel_api_key"
# Optional: enable LLM-based parsing for guest comments and messages
export ANTHROPIC_API_KEY="your_anthropic_api_key"
```

## Run

Start the day on the web page, then run:

```bash
node hotel.js
```

## Live Overrides

While the day is running, you can create/edit `override.json` to manually block rooms or adjust staff counts, for example:

```json
{"blocked_rooms":[204],"cleaners":1,"repairers":1}
```
