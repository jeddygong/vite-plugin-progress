import axios from 'axios';

const service = axios.create();

// Request interceptors
service.interceptors.request.use(
    (config) => {
        // do something
        return config;
    },
    (error: any) => {
        return Promise.reject(error);
    }
);

// Response interceptors
service.interceptors.response.use(
    (response) => {
        console.log(response);
        return response;
    },
    (error: any) => {
        // do something
        return Promise.reject(error);
    }
);

export default service;
