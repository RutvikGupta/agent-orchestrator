set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
cat > backlog.md <<'END'
- Summarize yesterday’s build log in five bullets.
- Change the wording and examples in two help pages using our style guide.
- Migrate the shared invoices schema across billing and reporting. The migration plan is settled.
- Design how billing, orders and reporting should share one ledger. Nothing is settled yet.
END
git add .
git commit -qm "Add sizing files"
mkdir .git/office
echo '{}' > .git/office/state
: > .git/office/calls
