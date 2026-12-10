import type { BookInput } from "@raft-library/shared";

/** Catalogue loaded into an empty cluster by its first leader. */
export const SEED_BOOKS: BookInput[] = [
  { title: "Designing Data-Intensive Applications", author: "Martin Kleppmann", isbn: "9781449373320", genre: "Computer Science", year: 2017, totalCopies: 3 },
  { title: "Distributed Systems", author: "Maarten van Steen, Andrew S. Tanenbaum", isbn: "9781543057386", genre: "Computer Science", year: 2017, totalCopies: 2 },
  { title: "Database Internals", author: "Alex Petrov", isbn: "9781492040347", genre: "Computer Science", year: 2019, totalCopies: 2 },
  { title: "The Pragmatic Programmer", author: "David Thomas, Andrew Hunt", isbn: "9780135957059", genre: "Computer Science", year: 2019, totalCopies: 3 },
  { title: "Structure and Interpretation of Computer Programs", author: "Harold Abelson, Gerald Jay Sussman", isbn: "9780262510875", genre: "Computer Science", year: 1996, totalCopies: 1 },
  { title: "Introduction to Algorithms", author: "Thomas H. Cormen et al.", isbn: "9780262046305", genre: "Computer Science", year: 2022, totalCopies: 2 },
  { title: "Dune", author: "Frank Herbert", isbn: "9780441172719", genre: "Science Fiction", year: 1965, totalCopies: 4 },
  { title: "The Left Hand of Darkness", author: "Ursula K. Le Guin", isbn: "9780441478125", genre: "Science Fiction", year: 1969, totalCopies: 2 },
  { title: "Neuromancer", author: "William Gibson", isbn: "9780441569595", genre: "Science Fiction", year: 1984, totalCopies: 2 },
  { title: "The Three-Body Problem", author: "Liu Cixin", isbn: "9780765382030", genre: "Science Fiction", year: 2014, totalCopies: 3 },
  { title: "Project Hail Mary", author: "Andy Weir", isbn: "9780593135204", genre: "Science Fiction", year: 2021, totalCopies: 1 },
  { title: "The Hobbit", author: "J. R. R. Tolkien", isbn: "9780547928227", genre: "Fantasy", year: 1937, totalCopies: 3 },
  { title: "A Wizard of Earthsea", author: "Ursula K. Le Guin", isbn: "9780547773742", genre: "Fantasy", year: 1968, totalCopies: 2 },
  { title: "The Name of the Wind", author: "Patrick Rothfuss", isbn: "9780756404741", genre: "Fantasy", year: 2007, totalCopies: 2 },
  { title: "Pride and Prejudice", author: "Jane Austen", isbn: "9780141439518", genre: "Classics", year: 1813, totalCopies: 2 },
  { title: "Nineteen Eighty-Four", author: "George Orwell", isbn: "9780452284234", genre: "Classics", year: 1949, totalCopies: 3 },
  { title: "To Kill a Mockingbird", author: "Harper Lee", isbn: "9780061120084", genre: "Classics", year: 1960, totalCopies: 2 },
  { title: "Frankenstein", author: "Mary Shelley", isbn: "9780141439471", genre: "Classics", year: 1818, totalCopies: 1 },
  { title: "Sapiens", author: "Yuval Noah Harari", isbn: "9780062316097", genre: "History", year: 2015, totalCopies: 2 },
  { title: "Guns, Germs, and Steel", author: "Jared Diamond", isbn: "9780393354324", genre: "History", year: 1997, totalCopies: 1 },
  { title: "Thinking, Fast and Slow", author: "Daniel Kahneman", isbn: "9780374533557", genre: "Nonfiction", year: 2011, totalCopies: 2 },
  { title: "The Code Breaker", author: "Walter Isaacson", isbn: "9781982115852", genre: "Nonfiction", year: 2021, totalCopies: 1 },
  { title: "The Martian", author: "Andy Weir", isbn: "9780553418026", genre: "Science Fiction", year: 2014, totalCopies: 2 },
  { title: "The Silent Patient", author: "Alex Michaelides", isbn: "9781250301697", genre: "Mystery", year: 2019, totalCopies: 2 },
];
