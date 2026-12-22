# Austrian sevDesk accounts

sevDesk serves Austrian businesses too. `sevdesk_account_info` says `country: AT` for an account
with the Austrian chart of accounts (skrAt). The server was built for German law; this file says
what works on an Austrian account and what to keep in mind.

> **Not tax advice.** Summary of the Austrian UStG 1994 and the U 30 form (2026) as of December 2026. Rates, exemptions and filing duties are questions for the user's Steuerberater.

## What the server does on an Austrian account

- **Reads** (documents, contacts, bank, summaries, aging, profit and loss) work as on German
  accounts; amounts are as sevDesk stores them.
- **Offers, invoices, credit notes and Abo-Rechnungen** (bookkeeping 1.0) take a tax rule, which
  the server writes as the 1.0 tax type Austrian documents carry:

  | `taxRuleId` | Case                                                                  | Rates                |
  | ----------- | --------------------------------------------------------------------- | -------------------- |
  | 1           | taxable domestic sale                                                 | 20, 13, 10, 4.9, 0 % |
  | 21          | reverse charge to an EU business customer (the account's 0 % tax set) | 0 %                  |
  | 3           | intra-community supply of goods (Art. 6 Abs. 1)                       | 0 %                  |
  | 2, 17       | export, or a service to a customer outside the EU                     | 0 %                  |
  | 11          | Kleinunternehmer (§ 6 Abs. 1 Z 27)                                    | 0 %                  |

  On a Kleinunternehmer account the default is 11, and 21, 2 and 17 stay allowed (reverse
  charge applies to them too); 1 and 3 are refused. An underachievement credit note without
  `taxRuleId` keeps the tax type and the tax text of the invoice it reduces, and a rule of another
  tax type is refused; one for an invoice
  from before a change between regular taxation and Kleinunternehmer is refused (sevDesk web app
  or tax adviser). Other rules (§ 13b, OSS, …), other countries' rates, 19 % (Jungholz and
  Mittelberg only), provision credit notes and Austrian accounts on Update 2.0 are refused.

  The server checks the rates only: the customer's UID for reverse charge and the invoice texts
  stay the user's job. For rule 21 the preview names the tax set it writes: check that it is the
  reverse-charge one. No Austrian draft was saved through the server for testing yet, so check the
  result in sevDesk.

- **`sevdesk_vat_preview_at`**: a preview of the Umsatzsteuervoranmeldung (U 30), see
  [below](#vat-pre-check-u-30).
- **Refused** (German law): `sevdesk_vat_summary` (UStVA), the `vat` and `reverse_charge`
  audits, `sevdesk_tax_rule_suggest`, the e-invoice preflight (XRechnung/ZUGFeRD), sevDesk's
  receipt guidance, and creating, changing, importing, recognizing and finalizing vouchers
  (Belege). Record vouchers in the sevDesk web app.

## VAT pre-check (U 30)

Tiers: `read`. The server files nothing: the UVA goes through FinanzOnline, due on the 15th of the
second month after the period; the ZM is due at the end of the month after it.

1. Ask whether the business is taxed on supplies (Sollbesteuerung) or on payment
   (Istbesteuerung, § 17: freelancers, and businesses not required to keep books with up to
   110,000 EUR turnover, by default). The preview is accrual only: for Istbesteuerung its figures
   belong to other periods. Say so and use it only to check completeness.
2. Completeness for the period: unbooked transactions (`sevdesk_transactions_list`) and drafts
   (`sevdesk_vouchers_list`, `sevdesk_invoices_list`). Drafts do not count.
3. `sevdesk_vat_preview_at` for the month or quarter:
   - Lines: Kz 000, 022 (20 %), 029 (10 %), 006 (13 %), 124 (4.9 %, supplies since July 2026), 017
     (goods to EU businesses), 016 (Kleinunternehmer), 060 (input VAT).
   - Month: a sale counts in the month of supply, one month later at most when the invoice is
     written after it. Services to EU businesses stay in the month of supply; they go into the ZM
     only, not into Kz 000 or 021. Input VAT counts once supply and invoice exist
     (or invoice and payment, when paid before the supply).
   - Kz 095 (Zahllast) is withheld when the preview finds something open. It cannot find
     everything (earlier instalments, a regulation that changed since): read the notes to the user. Work through `apart` and the notes with
     the user: exports or services abroad (`noteu`), 19 % and other rates, buyers without an EU
     UID, suppliers abroad, reverse charge received, payments before the supply, final
     invoices after advances, credit notes without a booking category, VAT that does not fit its rate.
   - `coverage.suppliersUnidentified`: for these suppliers neither UID nor address says where they
     are; they were taken as Austrian. Check them, foreign VAT is not deductible here.
4. `sevdesk_records_audit` with `check: duplicates` and `check: recurring_gaps` work; `vat` and
   `reverse_charge` are refused.

## Rates and texts (UStG 1994)

- **Rates** (§ 10): 20 % standard, 10 % and 13 % reduced (for example food, books, some
  services), 4.9 % for certain basic foods since 1 July 2026, 19 % for Jungholz and Mittelberg.
- **Invoices** (§ 11): an invoice above 10,000 EUR gross to a business needs the recipient's UID. With
  reverse charge the invoice names both UIDs and says that the tax liability passes to the
  recipient ("Übergang der Steuerschuld auf den Leistungsempfänger").
- **Kleinunternehmer** (§ 6 Abs. 1 Z 27): exempt without input VAT deduction; the invoice says so.

## UID (VAT identification number)

Austrian UIDs are `ATU` followed by 8 digits. `sevdesk_vat_id_check` checks the format and,
where enabled, asks VIES whether the UID is valid. For reverse charge and intra-community
supplies check the customer's UID before the invoice is finalized.

## Chart of accounts (EKR)

Austrian accounts use the Einheitskontenrahmen (EKR) in sevDesk (chart skrAt), not SKR03/SKR04:
the classes run from 0 (fixed assets) and 1 (inventory) through 2 (receivables, including
input VAT), 3 (liabilities, including VAT payable), 4 (revenue), 5 (materials), 6 (personnel), 7
(other operating expenses), 8 (financial result and taxes) to 9 (equity). The SKR03/SKR04 notes
in `accounts-skr03-skr04.md` do not apply; take account numbers from the account itself (the
sevDesk web app) and leave booking choices to the tax adviser.

## E-invoicing

There is no general B2B e-invoice obligation in Austria comparable to the German one (status
December 2026). Invoices to federal authorities must be e-invoices (ebInterface or PEPPOL, sent
via the Unternehmensserviceportal or PEPPOL). The German XRechnung/ZUGFeRD rules in
`e-invoicing.md` do not apply.

## Sources

- UStG 1994 (consolidated): [RIS](https://www.ris.bka.gv.at/GeltendeFassung.wxe?Abfrage=Bundesnormen&Gesetzesnummer=10004873)
- U 30 form 2026 (BMF): [formulare.bmf.gv.at](https://formulare.bmf.gv.at/service/formulare/inter-Steuern/pdfs/2026/U30.pdf)
- BMF guides: [U 1a](https://formulare.bmf.gv.at/service/formulare/inter-Steuern/pdfd/2023/U1a.pdf) (what each
  Kennzahl holds), [U 13a](https://formulare.bmf.gv.at/service/formulare/inter-Steuern/pdfd/9999/U13a.pdf) (ZM)
- Umsatzsteuervoranmeldung (USP): [usp.gv.at](https://www.usp.gv.at/themen/steuern-finanzen/umsatzsteuer-ueberblick/weitere-informationen-zur-umsatzsteuer/entstehen-der-steuerschuld-und-pflichten/umsatzsteuervoranmeldung.html)
- E-invoices to the federal government: [erb.gv.at](https://www.erb.gv.at)
- Tool reference of this server:
  [docs/tools.md](https://github.com/jaylann/mcp-server-sevdesk/blob/main/docs/tools.md)
