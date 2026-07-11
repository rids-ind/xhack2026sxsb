import time

def main():
    """Count from 1 to 200 seconds, printing each second."""
    for second in range(1, 201):
        print(f"Second {second}")
        time.sleep(1)

if __name__ == "__main__":
    main()