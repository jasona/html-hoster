# Share URL word lists

Each position contains 1,000 distinct lowercase words drawn from the Electronic Frontier Foundation's curated Long Wordlist, by Joseph Bonneau (2016). Source: https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt; methodology: https://www.eff.org/dice.

Adaptations: retain alphabetic words of 3–9 characters, exclude explicit/violent/medical terms with the documented denylist in scripts/build-wordlists.py, and distribute alphabetically across three positions. These are URL labels, not a password generator. Three independent positions provide 1,000,000,000 combinations per owner before suffix fallback. Committed lists make builds independent of network availability.

EFF materials are available under CC BY 3.0 US: https://www.eff.org/copyright and https://creativecommons.org/licenses/by/3.0/us/. Attribution remains here; changes described above.
