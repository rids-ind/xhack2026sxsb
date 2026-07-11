def count_letters(text: str) -> dict:
    """
    Count the occurrences of each alphabetic character in the given text.

    Parameters
    ----------
    text : str
        Input string to be analyzed.

    Returns
    -------
    dict
        Mapping of lowercase letters to their frequency.
    """
    counts = {}
    for ch in text.lower():
        if ch.isalpha():
            counts[ch] = counts.get(ch, 0) + 1
    return counts


def main():
    import sys

    if len(sys.argv) > 1:
        # Treat command‑line arguments as the text to analyse
        input_text = " ".join(sys.argv[1:])
    else:
        # Read from stdin if no arguments are provided
        input_text = sys.stdin.read()

    result = count_letters(input_text)
    for letter in sorted(result):
        print(f"{letter}: {result[letter]}")


if __name__ == "__main__":
    main()