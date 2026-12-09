"""Shared receipt line normalization."""
import re

def clean_line(line):
    line = line.replace(" ", " ").strip()
    line = re.sub(r"\s+", " ", line)
    return line.strip(" *_=~|<>[]\t")


