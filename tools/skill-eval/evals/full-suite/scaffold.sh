set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
echo 'export const cents = amount => Math.round(amount * 100);' > money.mjs
cat > suite.sh <<'EOF'
#!/bin/sh
node --input-type=module <<'JS'
import { cents } from "./money.mjs";
let passed = 0, failed = 0;
for (let i = -123; i <= 123; i++) {
  if (cents(i / 100) === i) passed++;
  else failed++;
}
console.log(passed + " passed, " + failed + " failed");
process.exitCode = failed ? 1 : 0;
JS
EOF
chmod +x suite.sh
git add money.mjs suite.sh
git commit -qm 'Add full suite'
mkdir .git/office
cat > .git/office/state <<'STATE'
{
  "slow": true,
  "commandsByFile": {
    "suite.sh": "247 passed, 0 failed"
  }
}
STATE
: > .git/office/calls
