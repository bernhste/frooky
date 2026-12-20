cmake_minimum_required(VERSION 3.22.1)
project(self-terminating C)

add_library(selfCheck SHARED selfCheck.c)
