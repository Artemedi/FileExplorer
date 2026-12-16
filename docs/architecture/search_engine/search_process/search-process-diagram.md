# Схема процесса поиска

![Схема процесса поиска](./search_process_chart.png)

```mermaid
graph TD
User[Пользователь вводит запрос] --> UI[UI отправляет запрос]
UI --> Engine[AutocompleteEngine]

    subgraph "Процесс поиска"
        Engine --> Normalize[Нормализация запроса]
        Normalize --> LRU[LRU-кэш]
        
        LRU -- "Попадание в кэш" --> Validate[Проверка существования пути]
        Validate -- "Путь существует" --> CachedResults[Вернуть из кэша]
        CachedResults -- "Ответ" --> Results[Результаты]
        Validate -- "Путь удалён" --> RemoveCache[Удалить из кэша]
        RemoveCache --> Radix
        
        LRU -- "Промах кэша" --> Radix[Adaptive Radix Trie]
        Radix --> EnoughCheck{Достаточно результатов?}
        
        EnoughCheck -- "Да" --> Ranking
        EnoughCheck -- "Нет" --> Fuzzy[Fuzzy-поиск]
        Fuzzy --> Ranking
        
        subgraph "Контекстные факторы"
            CD[Текущий каталог] --> Ranking
            FR[Частота] --> Ranking
            RR[Недавность] --> Ranking
            EW[Расширения] --> Ranking
            EF[Точные совпадения] --> Ranking
        end
        
        Ranking[Контекстное ранжирование] --> CacheTop[Сохранить топ в кэш]
        CacheTop --> Results
    end
```
