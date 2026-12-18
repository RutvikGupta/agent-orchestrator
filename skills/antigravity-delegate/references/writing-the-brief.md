# Writing the brief

State the outcome, workspace, allowed paths and commands to run. Say who owns commits
and publication. For a review, name the changes and the evidence to check. Set permission
restrictions in the relay flags as well as the brief.

Ask for a short report listing changes, checks and unresolved issues. Include the required
`orch-result` block when using Agent Orchestrator. To resume, send just the new instruction
or correction. Antigravity keeps earlier turns in the conversation.

In standalone web briefs, instruct the agent to try configured Firecrawl MCP search or scrape first
and fall back to built-in web tools if missing or unsuccessful (reporting the tool used; other
Firecrawl tools require an explicit request by name), because Firecrawl handles JS-rendered pages
cleanly while falling back avoids stalling on quota or auth errors.
