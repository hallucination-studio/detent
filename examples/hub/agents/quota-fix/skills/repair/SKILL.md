# Repair pagination in a separate code review
Use gitlab_api to read internal/ledger/page.go and page_test.go at the supplied SHA.
Retain a single-entry control and test 137 entries. POST /repository/commits for
the two files on detent/quota-fix and /merge_requests targeting main. Run Go tests
in CI. Leave approval, protected release, rollback and forward verification to the
maintainer. Send audit requests to @quota-ledger. Never inspect audit jobs or data.
