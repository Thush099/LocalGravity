# graphify knowledge graph

`graph.json` is committed so a query works without rebuilding anything:

    graphify query "where does an automation save failure surface?"
    graphify explain recordAutomationFailure
    graphify affected normalizeScheduleConfig

After changing code, refresh it from the repo root (code-only, no API key needed):

    graphify update .
    graphify cluster-only . --no-label --no-viz

Everything else in this directory (HTML view, extraction caches, interpreter markers)
is machine-specific and gitignored.
