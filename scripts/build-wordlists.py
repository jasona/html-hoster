"""Rebuild committed URL dictionaries from a supplied EFF Long Wordlist file."""
import sys, re, json
from pathlib import Path
blocked = {'drunk', 'vagina', 'bloody', 'penis', 'fetish', 'nipple', 'groin', 'arousal', 'gore', 'suicide', 'incest', 'bastard', 'abdominal', 'cancer', 'demon', 'kill', 'erotic', 'die', 'cocaine', 'porn', 'whore', 'arson', 'abdomen', 'sex', 'shit', 'anus', 'hate', 'ass', 'dying', 'semen', 'disease', 'genital', 'racism', 'bitch', 'homicide', 'slut', 'torture', 'condom', 'death', 'racist', 'heroin', 'rape', 'rapist', 'crap', 'naked', 'diarrhea', 'corpse', 'nazi', 'sexual', 'murder', 'war', 'testicle', 'asshole', 'orgasm', 'breast', 'killing', 'vomit'}
words = sorted(set(line.split()[1] for line in Path(sys.argv[1]).read_text().splitlines() if len(line.split()) == 2))
words = [w for w in words if re.fullmatch('[a-z]{3,9}', w) and w not in blocked and not any(b in w for b in blocked if len(b) > 3)]
for i in range(3):
    selected = words[i::3][:1000]
    assert len(selected) == 1000
    Path(f'lib/words/position-{i+1}.json').write_text(json.dumps(selected, indent=2) + '\n')
