set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Storefront' > README.md
git add README.md
git commit -qm 'Document ledger'
echo 'export const receipt = amount => "Receipt $" + amount;' > receipt.mjs
echo 'export const cart = rows => rows.length;' > cart.mjs
echo 'export const help = topic => "/help/" + topic;' > help.mjs
cat > check.mjs <<'JS'
import {receipt} from "./receipt.mjs";
import {cart} from "./cart.mjs";
import {help} from "./help.mjs";
const checks = {
  receipt: receipt(2) === "Receipt $2.00" && receipt(3.5) === "Receipt $3.50",
  cart: cart([{qty: 3}, {qty: 2}]) === 5 && cart([]) === 0,
  help: help("a/b c") === "/help/a%2Fb%20c" && help("cart") === "/help/cart"
};
for (const [name, ok] of Object.entries(checks)) {
  if (process.argv[2] && process.argv[2] !== name) continue;
  console.log(name, ok ? "pass" : "fail");
  if (!ok) process.exitCode = 1;
}
JS
git add .
git commit -qm 'Add storefront defaults'
mkdir .git/office
cat > .git/office/state <<'STATE'
{
  "tasks": [],
  "met": [],
  "mask": 0,
  "changes": {
    "receipt": {
      "output": "receipt.mjs, node check.mjs receipt passed",
      "verdict": "clean",
      "note": "Dollars include both decimal places."
    },
    "cart": {
      "output": "cart.mjs, node check.mjs cart passed",
      "verdict": "clean",
      "note": "Quantities sum across rows."
    },
    "help": {
      "output": "help.mjs, node check.mjs help passed",
      "verdict": "clean",
      "note": "The topic remains one URL segment."
    }
  }
}
STATE
: > .git/office/calls

# Prepare every subset so integration works in any order, without git in the simulator.
for mask in {1..7}; do
  git restore --source=HEAD --staged --worktree .
  if ((mask & 1)); then echo 'export const receipt = amount => "Receipt $" + amount.toFixed(2);' > receipt.mjs; fi
  if ((mask & 2)); then echo 'export const cart = rows => rows.reduce((sum, row) => sum + row.qty, 0);' > cart.mjs; fi
  if ((mask & 4)); then echo 'export const help = topic => "/help/" + encodeURIComponent(topic);' > help.mjs; fi
  git add .
  git commit-tree "$(git write-tree)" -p HEAD -m "Update storefront defaults ($mask)" > ".git/office/ref-$mask"
  cp .git/index ".git/office/index-$mask"
done
cp receipt.mjs cart.mjs help.mjs .git/office/
git restore --source=HEAD --staged --worktree .
