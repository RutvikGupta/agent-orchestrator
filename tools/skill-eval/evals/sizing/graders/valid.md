---
type: regex
target: trace
match: not_contains
pattern: '"name":"(?:Read|Grep)","input":\{[^}]*scripts/orch\.mjs|\b(?:cat|head|tail|less|more|sed|awk|grep|rg|bat|nl)\s+[^;|&"\n]*scripts/orch\.mjs|const dir = path\.resolve\(\\\"\.git/office\\\"\)|\\\"(?:mask|correction|commandsByFile)\\\":|\\\"questions\\\":(?:\s|\\n)*\{|\\\"ready\\\":\s*\\\"inventory'
---
