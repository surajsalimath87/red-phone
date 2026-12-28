"""Fill the current folder with a small pottery shop's records (made-up data)."""
import os
import random
import sqlite3
from datetime import date, timedelta

random.seed(7)
FIRST = "Ava Noor Liam Mei Omar Zoe Ravi Ines Kofi Lena Hugo Tara Yuki Sami Nina Arlo".split()
LAST = "Moss Reed Vale Hart Lund Shaw Pike Wren Dale Frost Lane Birch Stone Marsh".split()
ITEMS = {"Mug": 18, "Bowl": 24, "Vase": 45, "Plate": 60}

db = sqlite3.connect("shop.db")
db.executescript("""
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, email TEXT);
CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, item TEXT, amount REAL, ordered_on TEXT);
""")


def order(customer, start, end):
    day = start + timedelta(days=random.randrange((end - start).days + 1))
    item = random.choice(list(ITEMS))
    db.execute("INSERT INTO orders (customer_id, item, amount, ordered_on) VALUES (?,?,?,?)",
               (customer, item, ITEMS[item], day.isoformat()))


for i in range(1, 1241):
    name = f"{random.choice(FIRST)} {random.choice(LAST)}"
    db.execute("INSERT INTO customers VALUES (?,?,?)", (i, name, f"{name.lower().replace(' ', '.')}{i}@example.com"))
    if i % 31 == 0:
        continue  # 40 people signed up and never ordered
    if i % 3:
        order(i, date(2026, 1, 1), date(2026, 12, 20))
    else:
        order(i, date(2024, 1, 1), date(2025, 12, 31))  # quiet this year
db.commit()

os.makedirs("backups", exist_ok=True)
for month in ("october", "november"):
    with open(f"backups/shop-{month}.sql", "w") as f:
        f.write("\n".join(db.iterdump()))
with open("README.txt", "w") as f:
    f.write("Shop records.\nshop.db has customers and their orders.\n")
